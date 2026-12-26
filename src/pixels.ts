import type { Browser } from 'playwright';

import type { Rect } from './measure.ts';

/** 같은 레이어가 시안 그림과 화면 그림에서 차지한 자리 */
export interface Region {
  id: string;
  design: Rect;
  rendered: Rect;
}

export interface PixelResult {
  /** 비교한 픽셀 수. 글자에 가려진 곳은 뺀다. */
  total: number;
  different: number;
}

interface Input {
  design: string;
  rendered: string;
  regions: Region[];
  /** 비교하지 않을 자리. 시안 그림 기준이다. */
  masks: Rect[];
  tolerance: number;
  blendTolerance: number;
}

// 피그마와 크롬이 경계를 다듬는 방식이 달라 생기는 색 차이(0–255)
const CHANNEL_TOLERANCE = 8;

// 선이 픽셀을 일부만 덮을 때 두 쪽이 섞는 농도의 차이(0–255). 1.67px 선에서 28까지 벌어진다.
const BLEND_TOLERANCE = 32;

/** 시안 그림의 크기가 size와 다르면 undefined를 준다. */
export async function comparePixels(
  browser: Browser,
  images: { design: Buffer; rendered: Buffer },
  size: { width: number; height: number },
  regions: Region[],
  masks: Rect[],
): Promise<Map<string, PixelResult> | undefined> {
  // 피그마는 큰 그림을 줄여서 준다.
  const { width, height } = pngSize(images.design);
  if (Math.abs(width - size.width) > 1 || Math.abs(height - size.height) > 1) return undefined;

  const page = await browser.newPage();
  const results = await page.evaluate(compareInPage, {
    design: images.design.toString('base64'),
    rendered: images.rendered.toString('base64'),
    regions,
    masks,
    tolerance: CHANNEL_TOLERANCE,
    blendTolerance: BLEND_TOLERANCE,
  });
  await page.close();
  return new Map(results);
}

/** PNG 머리말에 적힌 크기 */
export function pngSize(png: Buffer): { width: number; height: number } {
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

// 브라우저 안에서 실행되므로 이 함수 밖의 값은 쓸 수 없다.
async function compareInPage({ design, rendered, regions, masks, tolerance, blendTolerance }: Input): Promise<[string, PixelResult][]> {
  const load = async (base64: string) => {
    const image = new Image();
    image.src = `data:image/png;base64,${base64}`;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext('2d', { willReadFrequently: true })!;
    // 바탕이 없는 시안은 투명하게 저장되지만 화면의 기본 바탕은 흰색이다.
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0);
    return context;
  };
  const [designImage, renderedImage] = await Promise.all([load(design), load(rendered)]);

  return regions.map((region) => {
    const width = Math.max(1, Math.round(region.design.width));
    const height = Math.max(1, Math.round(region.design.height));
    // 가장자리 픽셀도 이웃을 볼 수 있게 1px 넓게 자른다.
    const stride = width + 2;
    const crop = (context: CanvasRenderingContext2D, { x, y }: Rect) =>
      context.getImageData(Math.round(x) - 1, Math.round(y) - 1, stride, height + 2).data;
    const a = crop(designImage, region.design);
    const b = crop(renderedImage, region.rendered);

    const rangeAround = (image: ImageDataArray, pixel: number, channel: number) => {
      let low = 255;
      let high = 0;
      for (const row of [-stride, 0, stride]) {
        for (const column of [-1, 0, 1]) {
          const value = image[(pixel + row + column) * 4 + channel]!;
          low = Math.min(low, value);
          high = Math.max(high, value);
        }
      }
      return { low, high };
    };
    const rangeOf = (image: ImageDataArray) =>
      [0, 1, 2, 3].map((channel) => {
        let low = 255;
        let high = 0;
        for (let i = channel; i < image.length; i += 4) {
          // 그림 밖을 자른 픽셀은 투명하다.
          if (image[i - channel + 3] === 0) continue;
          low = Math.min(low, image[i]!);
          high = Math.max(high, image[i]!);
        }
        return { low, high };
      });
    const ranges = new Map([a, b].map((image) => [image, rangeOf(image)]));

    // 선이나 도형의 경계라서 색이 섞인 픽셀인지. 온전히 칠해진 픽셀은 그림에서 가장 어둡거나 밝다.
    const isBlended = (image: ImageDataArray, pixel: number, channel: number) => {
      const value = image[pixel * 4 + channel]!;
      const whole = ranges.get(image)![channel]!;
      const { low, high } = rangeAround(image, pixel, channel);
      return value > whole.low + tolerance && value < whole.high - tolerance && high - low > blendTolerance;
    };

    // 경계는 1px 안에서 어긋날 수 있으므로, 상대 그림의 이웃 색 범위 안이면 같다고 본다.
    const isNear = (from: ImageDataArray, to: ImageDataArray, pixel: number) =>
      [0, 1, 2, 3].every((channel) => {
        const { low, high } = rangeAround(to, pixel, channel);
        const value = from[pixel * 4 + channel]!;
        const limit = isBlended(from, pixel, channel) ? blendTolerance : tolerance;
        return value >= low - limit && value <= high + limit;
      });

    const result = { total: 0, different: 0 };
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const left = region.design.x + x;
        const top = region.design.y + y;
        const isMasked = masks.some(
          (mask) => left >= mask.x - 1 && left <= mask.x + mask.width && top >= mask.y - 1 && top <= mask.y + mask.height,
        );
        if (isMasked) continue;
        const pixel = (y + 1) * stride + x + 1;
        result.total++;
        if (!isNear(a, b, pixel) || !isNear(b, a, pixel)) result.different++;
      }
    }
    return [region.id, result];
  });
}
