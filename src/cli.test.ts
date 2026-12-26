import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('./cli.ts', import.meta.url));
const design = (id: string, width: number, height: number) => ({
  document: { id, name: 'Page', type: 'FRAME', absoluteBoundingBox: { x: 0, y: 0, width, height }, fills: [], children: [] },
});
const page = (mobileHeight: number) =>
  `data:text/html,${encodeURIComponent(`<!doctype html><style>*{margin:0}div{height:80px}
    @media(max-width:500px){div{height:${mobileHeight}px}}</style><div data-figma-id="1:1 2:1"></div>`)}`;

describe('설정 파일로 check', () => {
  let dir: string;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pxlint-'));
    await writeFile(join(dir, 'pc.json'), JSON.stringify(design('1:1', 1200, 80)));
    await writeFile(join(dir, 'mobile.json'), JSON.stringify(design('2:1', 375, 60)));
  });
  after(() => rm(dir, { recursive: true }));

  const run = async (config: unknown, ...args: string[]) => {
    await writeFile(join(dir, 'pxlint.config.json'), JSON.stringify(config));
    return spawnSync(process.execPath, [CLI, 'check', ...args], { cwd: dir, encoding: 'utf8' });
  };

  it('같은 화면을 시안마다 그 크기로 열어 비교한다', async () => {
    const { status, stdout } = await run([
      { url: page(60), snapshot: 'pc.json' },
      { url: page(60), snapshot: 'mobile.json' },
    ]);
    assert.match(stdout, /전체 화면 2개: 통과 2, 확인 필요 0, 실패 0/);
    assert.equal(status, 0);
  });

  it('하나라도 틀리거나 열지 못하면 실패하고, 나머지도 끝까지 검사한다', async () => {
    const { status, stdout } = await run([
      { url: page(64), snapshot: 'none.json' },
      { url: page(64), snapshot: 'mobile.json' },
      { url: page(64), snapshot: 'pc.json' },
    ]);
    assert.match(stdout, /검사하지 못함.*none\.json/);
    assert.match(stdout, /box\.height: 시안 60, 화면 64/);
    assert.match(stdout, /전체 화면 3개: 통과 1, 확인 필요 0, 실패 2/);
    assert.equal(status, 1);
  });

  it('--report로 모든 화면의 결과를 HTML 파일 하나에 담는다', async () => {
    const pc = design('1:1', 1200, 80);
    pc.document.name = '<img src=x onerror=alert(1)>';
    await writeFile(join(dir, 'odd.json'), JSON.stringify(pc));
    const screens = [
      { url: page(64), snapshot: 'mobile.json' },
      { url: page(64).replace('1%3A1', '9%3A9'), snapshot: 'odd.json' },
      { url: page(64).replace('80px', '90px'), snapshot: 'odd.json' },
    ];
    const { status, stdout } = await run(screens, '--report', 'out/report.html');
    const html = await readFile(join(dir, 'out/report.html'), 'utf8');
    assert.equal(status, 1);
    assert.match(stdout, /리포트: out\/report\.html/);
    assert.match(html, /화면 3개 중 통과 0, 확인 필요 0, 실패 3/);
    assert.match(html, /<code>box\.height<\/code><td>60<td>64<td>\+4/);
    assert.match(html, /검사하지 못함\..*0개 연결됨/);
    assert.match(html, /--rendered:url\(data:image\/png;base64,iVBOR/);
    assert.ok(html.includes('&#60;img src=x') && !html.includes('<img'));
  });

  it('잘못 적은 설정과 설정 파일에서 무시될 옵션은 거절한다', async () => {
    const typo = await run([{ url: page(60), snapshot: 'pc.json', viewports: {} }]);
    assert.match(typo.stderr, /형식이 맞지 않습니다[^]*viewports/);
    assert.equal(typo.status, 1);
    assert.equal((await run([])).status, 1);
    assert.equal((await run([{ url: page(60), snapshot: 'pc.json' }], '--viewport', '10x10')).status, 1);
  });
});

describe('도움말과 오류', () => {
  let dir: string;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pxlint-'));
    await writeFile(join(dir, 'pc.json'), JSON.stringify(design('1:1', 1200, 80)));
  });
  after(() => rm(dir, { recursive: true }));

  const run = (...args: string[]) => spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: 'utf8' });

  it('--help와 -h는 사용법을 보여주고 성공한다', () => {
    for (const args of [['--help'], ['-h'], ['check', '--help']]) {
      const { status, stdout, stderr } = run(...args);
      assert.match(stdout, /^사용법:/);
      assert.equal(stderr, '');
      assert.equal(status, 0);
    }
  });

  it('잘못 쓰면 코드 위치 없이 이유만 알려주고 실패한다', () => {
    const cases: [string[], RegExp][] = [
      [['--hepl'], /--hepl[^]*사용법:/],
      [['check', page(60), 'pc.json', '--viewport', 'abc'], /^--viewport는 1920x1080처럼 적어 주세요: abc\n$/],
      [['check', page(60), 'none.json'], /^파일이 없습니다: none\.json\n$/],
      [['check', page(60), 'pc.json', '--map', 'none.json'], /^파일이 없습니다: none\.json\n$/],
      [['check', 'http://localhost:1', 'pc.json'], /^화면을 열 수 없습니다\. 서버가 켜져 있고 주소가 맞는지 확인하세요: http:\/\/localhost:1\n.*net::ERR_\S+.*\n$/],
    ];
    for (const [args, message] of cases) {
      const { status, stderr } = run(...args);
      assert.match(stderr, message);
      assert.doesNotMatch(stderr, /^ +at /m);
      assert.equal(status, 1);
    }
  });
});
