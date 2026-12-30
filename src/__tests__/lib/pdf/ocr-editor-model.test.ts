import { describe, it, expect } from 'vitest';
import {
  type OcrEdPage,
  buildBlocksFromTesseract,
  buildPageModel,
  clusterTableColumns,
  confirmWord,
  deleteBlock,
  deleteLine,
  estimateSkewAngle,
  findLine,
  getBlockParagraphs,
  getLineText,
  getPageStats,
  getPageTables,
  getPageText,
  getWordRangesInLine,
  listLowConfidenceWords,
  mergeRegionResult,
  nextLowConfidenceWord,
  otsuThreshold,
  replaceLineText,
  replaceWordText,
  setBlockType,
  setPageVerified,
  splitLineIntoWordBoxes,
  wordsToTable,
} from '@/lib/pdf/ocr-editor/model';

/** Tesseract-like word: 10px per character, 20px tall */
function w(text: string, x0: number, y0: number, confidence = 95) {
  return { text, confidence, bbox: { x0, y0, x1: x0 + text.length * 10, y1: y0 + 20 } };
}

function line(words: ReturnType<typeof w>[]) {
  return {
    words,
    bbox: {
      x0: Math.min(...words.map(x => x.bbox.x0)),
      y0: Math.min(...words.map(x => x.bbox.y0)),
      x1: Math.max(...words.map(x => x.bbox.x1)),
      y1: Math.max(...words.map(x => x.bbox.y1)),
    },
  };
}

/** Two blocks: a heading, and a body with two paragraphs */
function sampleData() {
  return {
    text: 'ignored',
    blocks: [
      {
        bbox: { x0: 50, y0: 40, x1: 300, y1: 60 },
        paragraphs: [{ lines: [line([w('Annual', 50, 40), w('Rep0rt', 120, 40, 41)])] }],
      },
      {
        bbox: { x0: 50, y0: 100, x1: 400, y1: 200 },
        paragraphs: [
          {
            lines: [
              line([w('The', 50, 100), w('qu1ck', 90, 100, 55), w('brown', 150, 100)]),
              line([w('fox', 50, 130), w('jumps', 90, 130, 69.6)]),
            ],
          },
          { lines: [line([w('Second', 50, 170), w('paragraph', 120, 170, 70)])] },
        ],
      },
      // Empty block and whitespace-only word must be dropped
      { bbox: { x0: 0, y0: 0, x1: 5, y1: 5 }, paragraphs: [{ lines: [line([w('  ', 0, 0)])] }] },
    ],
  };
}

function samplePage(): OcrEdPage {
  return buildPageModel(sampleData(), { width: 600, height: 800 });
}

describe('ocr-editor model: building', () => {
  it('builds blocks -> lines -> words with boxes and confidence', () => {
    const page = samplePage();
    expect(page.width).toBe(600);
    expect(page.height).toBe(800);
    expect(page.verified).toBe(false);
    expect(page.blocks).toHaveLength(2);
    expect(page.blocks[0].lines).toHaveLength(1);
    expect(page.blocks[1].lines).toHaveLength(3);
    expect(page.blocks[1].lines.map(l => l.para)).toEqual([0, 0, 1]);

    const word = page.blocks[0].lines[0].words[1];
    expect(word.text).toBe('Rep0rt');
    expect(word.confidence).toBe(41);
    expect(word.bbox).toEqual({ x0: 120, y0: 40, x1: 180, y1: 60 });
    expect(page.blocks[0].bbox).toEqual({ x0: 50, y0: 40, x1: 180, y1: 60 });

    const ids = page.blocks.flatMap(b => [b.id, ...b.lines.flatMap(l => [l.id, ...l.words.map(x => x.id)])]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('applies a region offset and area type', () => {
    const blocks = buildBlocksFromTesseract(sampleData(), { offsetX: 100, offsetY: 200, type: 'table' });
    expect(blocks[0].type).toBe('table');
    expect(blocks[0].lines[0].words[0].bbox).toEqual({ x0: 150, y0: 240, x1: 210, y1: 260 });
  });

  it('falls back to the flat word list when there is no block tree', () => {
    const blocks = buildBlocksFromTesseract({
      blocks: null,
      words: [w('b', 100, 12), w('a', 10, 10), w('c', 10, 50)],
    });
    expect(blocks).toHaveLength(1);
    expect(blocks[0].lines.map(getLineText)).toEqual(['a b', 'c']);
  });

  it('handles missing data', () => {
    expect(buildBlocksFromTesseract(null)).toEqual([]);
    expect(buildBlocksFromTesseract({})).toEqual([]);
  });
});

describe('ocr-editor model: queries and text', () => {
  it('lists low-confidence words in reading order', () => {
    const page = samplePage();
    expect(listLowConfidenceWords(page, 70).map(x => x.text)).toEqual(['Rep0rt', 'qu1ck']);
    // 69.6 rounds to 70, "paragraph" is exactly 70: both are not below 70
    expect(listLowConfidenceWords(page, 71).map(x => x.text)).toEqual([
      'Rep0rt', 'qu1ck', 'jumps', 'paragraph',
    ]);
    expect(listLowConfidenceWords(page, 10)).toEqual([]);
  });

  it('walks low-confidence words forwards and backwards with wrap-around', () => {
    const page = samplePage();
    const first = nextLowConfidenceWord(page, 70, null)!;
    expect(first.text).toBe('Rep0rt');
    const second = nextLowConfidenceWord(page, 70, first.wordId)!;
    expect(second.text).toBe('qu1ck');
    expect(nextLowConfidenceWord(page, 70, second.wordId)!.text).toBe('Rep0rt');
    expect(nextLowConfidenceWord(page, 70, first.wordId, -1)!.text).toBe('qu1ck');

    // Starting from a confident word continues from its position
    const brown = page.blocks[1].lines[0].words[2];
    expect(nextLowConfidenceWord(page, 70, brown.id)!.text).toBe('Rep0rt');
    const annual = page.blocks[0].lines[0].words[0];
    expect(nextLowConfidenceWord(page, 70, annual.id)!.text).toBe('Rep0rt');
    expect(nextLowConfidenceWord(page, 5, null)).toBeNull();
  });

  it('reconstructs text in reading order', () => {
    const page = samplePage();
    expect(getPageText(page)).toBe(
      'Annual Rep0rt\n\nThe qu1ck brown\nfox jumps\nSecond paragraph'
    );
    expect(getBlockParagraphs(page.blocks[1])).toEqual([
      'The qu1ck brown fox jumps',
      'Second paragraph',
    ]);
  });

  it('joins CJK words without spaces and reports word ranges', () => {
    const blocks = buildBlocksFromTesseract({
      blocks: [{ paragraphs: [{ lines: [line([w('日本', 0, 0), w('語', 30, 0), w('PDF', 50, 0), w('ok', 90, 0)])] }] }],
    });
    const l = blocks[0].lines[0];
    expect(getLineText(l)).toBe('日本語 PDF ok');
    const ranges = getWordRangesInLine(l);
    expect(ranges.map(r => getLineText(l).slice(r.start, r.end))).toEqual(['日本', '語', 'PDF', 'ok']);
  });

  it('computes page statistics', () => {
    const stats = getPageStats(samplePage(), 70);
    expect(stats).toMatchObject({ blocks: 2, lines: 4, words: 9, lowConfidence: 2 });
    expect(stats.meanConfidence).toBeGreaterThan(70);
  });
});

describe('ocr-editor model: edit operations', () => {
  it('replaces a word, keeps its box and does not mutate the input', () => {
    const page = samplePage();
    const before = JSON.stringify(page);
    const target = page.blocks[0].lines[0].words[1];
    const next = replaceWordText(page, target.id, ' Report ');

    expect(JSON.stringify(page)).toBe(before);
    const edited = next.blocks[0].lines[0].words[1];
    expect(edited).toMatchObject({ id: target.id, text: 'Report', confidence: 100, edited: true });
    expect(edited.bbox).toEqual(target.bbox);
    expect(next.blocks[1]).toBe(page.blocks[1]); // untouched blocks are shared
    expect(listLowConfidenceWords(next, 70).map(x => x.text)).toEqual(['qu1ck']);
  });

  it('removes a word (and an emptied line/block) when replaced by nothing', () => {
    let page = samplePage();
    const [annual, report] = page.blocks[0].lines[0].words;
    page = replaceWordText(page, annual.id, '');
    expect(page.blocks[0].lines[0].words).toHaveLength(1);
    expect(page.blocks[0].bbox.x0).toBe(120);
    page = replaceWordText(page, report.id, '   ');
    expect(page.blocks).toHaveLength(1);
    expect(getPageText(page).startsWith('The qu1ck')).toBe(true);
  });

  it('confirms a word without changing its text', () => {
    const page = samplePage();
    const target = page.blocks[1].lines[0].words[1];
    const next = confirmWord(page, target.id);
    expect(next.blocks[1].lines[0].words[1]).toMatchObject({ text: 'qu1ck', confidence: 100 });
  });

  it('replaces a line with the same word count, keeping boxes', () => {
    const page = samplePage();
    const l = page.blocks[1].lines[0];
    const next = replaceLineText(page, l.id, 'The quick brown');
    const words = next.blocks[1].lines[0].words;
    expect(words.map(x => x.text)).toEqual(['The', 'quick', 'brown']);
    expect(words.map(x => x.bbox)).toEqual(l.words.map(x => x.bbox));
    expect(words[0]).toBe(l.words[0]); // unchanged word untouched
    expect(words[1]).toMatchObject({ confidence: 100, edited: true });
    // No change -> same page object
    expect(replaceLineText(page, l.id, ' The  qu1ck brown ')).toBe(page);
  });

  it('re-splits words proportionally across the line box when the count changes', () => {
    const page = samplePage();
    const l = page.blocks[1].lines[0]; // x0 50 .. x1 200
    const next = replaceLineText(page, l.id, 'ab cdef');
    const edited = findLine(next, l.id)!.line;
    expect(edited.bbox).toEqual(l.bbox);
    expect(edited.words.map(x => x.text)).toEqual(['ab', 'cdef']);
    // 2 + 4 chars + 1 gap = 7 units over 150px
    const unit = 150 / 7;
    expect(edited.words[0].bbox.x0).toBeCloseTo(50);
    expect(edited.words[0].bbox.x1).toBeCloseTo(50 + 2 * unit);
    expect(edited.words[1].bbox.x0).toBeCloseTo(50 + 3 * unit);
    expect(edited.words[1].bbox.x1).toBeCloseTo(200);
    expect(edited.words.every(x => x.bbox.y0 === l.bbox.y0 && x.bbox.y1 === l.bbox.y1)).toBe(true);
    expect(edited.words.every(x => x.confidence === 100)).toBe(true);
  });

  it('lays out right-to-left tokens from the right edge', () => {
    const boxes = splitLineIntoWordBoxes({ x0: 0, y0: 0, x1: 70, y1: 10 }, ['ab', 'cdef'], true);
    expect(boxes[0].x1).toBeCloseTo(70);
    expect(boxes[0].x0).toBeCloseTo(50);
    expect(boxes[1].x0).toBeCloseTo(0);
  });

  it('deletes a line when its text is cleared, and deletes lines/blocks', () => {
    const page = samplePage();
    const l = page.blocks[1].lines[1];
    const cleared = replaceLineText(page, l.id, '  ');
    expect(cleared.blocks[1].lines).toHaveLength(2);
    expect(deleteLine(page, l.id).blocks[1].lines).toHaveLength(2);

    const without = deleteBlock(page, page.blocks[0].id);
    expect(without.blocks).toHaveLength(1);
    expect(getPageText(without)).not.toContain('Annual');
    expect(deleteBlock(page, 'missing')).toBe(page);
  });

  it('marks pages verified and changes block types', () => {
    const page = samplePage();
    expect(setPageVerified(page, true).verified).toBe(true);
    expect(setPageVerified(page, false)).toBe(page);
    const ignored = setBlockType(page, page.blocks[0].id, 'picture');
    expect(ignored.blocks[0].type).toBe('picture');
    expect(getPageText(ignored)).not.toContain('Annual');
    expect(listLowConfidenceWords(ignored, 70).map(x => x.text)).toEqual(['qu1ck']);
  });

  it('merges a re-recognised region: replaces words inside, inserts in reading order', () => {
    const page = setPageVerified(samplePage(), true);
    // Region covering line 2 of the body ("fox jumps", y 130..150)
    const region = { x0: 40, y0: 125, x1: 420, y1: 155 };
    const fresh = buildBlocksFromTesseract(
      { blocks: [{ paragraphs: [{ lines: [line([w('fox', 10, 5), w('leaps', 50, 5, 99)])] }] }] },
      { offsetX: region.x0, offsetY: region.y0 }
    );
    const next = mergeRegionResult(page, region, 'text', fresh);

    expect(next.verified).toBe(false);
    expect(getPageText(next)).toContain('fox leaps');
    expect(getPageText(next)).not.toContain('jumps');
    expect(next.blocks).toHaveLength(3);
    // Body block shrank to 2 lines but kept its other words
    expect(next.blocks.find(b => b.id === page.blocks[1].id)!.lines).toHaveLength(2);
    expect(fresh[0].lines[0].words[0].bbox.x0).toBe(50);
    // Heading stays first
    expect(next.blocks[0].id).toBe(page.blocks[0].id);
  });

  it('merges a picture region as an ignore marker and can replace it later', () => {
    const page = samplePage();
    const region = { x0: 0, y0: 30, x1: 600, y1: 70 }; // heading
    const ignored = mergeRegionResult(page, region, 'picture', []);
    expect(getPageText(ignored)).not.toContain('Annual');
    const marker = ignored.blocks.find(b => b.type === 'picture')!;
    expect(marker.bbox).toEqual(region);
    expect(ignored.blocks[0]).toBe(marker);

    const fresh = buildBlocksFromTesseract({
      blocks: [{ paragraphs: [{ lines: [line([w('Title', 50, 40)])] }] }],
    });
    const again = mergeRegionResult(ignored, region, 'text', fresh);
    expect(again.blocks.some(b => b.type === 'picture')).toBe(false);
    expect(getPageText(again).startsWith('Title')).toBe(true);
  });
});

describe('ocr-editor model: tables', () => {
  const tableWords = [
    w('Item', 10, 10), w('Qty', 200, 10), w('Unit', 320, 10), w('price', 370, 10),
    w('Steel', 10, 40), w('bar', 70, 40), w('12', 200, 42), w('450.00', 320, 40),
    w('Cement', 10, 70), w('7', 200, 70), w('1,200', 320, 70),
    w('Sand', 10, 100), w('95.5', 320, 100),
  ];

  it('clusters columns from x gaps', () => {
    const columns = clusterTableColumns(tableWords);
    expect(columns).toHaveLength(3);
    expect(columns[0].x0).toBe(10);
    expect(columns[1].x0).toBe(200);
    expect(columns[2]).toEqual({ x0: 320, x1: 420 });
  });

  it('builds rows and cells, leaving missing cells empty', () => {
    expect(wordsToTable(tableWords)).toEqual([
      ['Item', 'Qty', 'Unit price'],
      ['Steel bar', '12', '450.00'],
      ['Cement', '7', '1,200'],
      ['Sand', '', '95.5'],
    ]);
  });

  it('returns tables only for blocks typed table', () => {
    const blocks = buildBlocksFromTesseract(
      { blocks: [{ paragraphs: [{ lines: [line(tableWords.slice(0, 4)), line(tableWords.slice(4, 8))] }] }] },
      { type: 'table' }
    );
    const page: OcrEdPage = { ...samplePage(), blocks: [...samplePage().blocks, ...blocks] };
    const tables = getPageTables(page);
    expect(tables).toHaveLength(1);
    expect(tables[0][1]).toEqual(['Steel bar', '12', '450.00']);
    expect(getPageText(page)).toContain('Steel bar\t12\t450.00');
    expect(wordsToTable([])).toEqual([]);
  });
});

describe('ocr-editor model: image analysis', () => {
  it('finds an Otsu threshold between two modes', () => {
    const hist = new Array(256).fill(0);
    hist[30] = 500;
    hist[220] = 1500;
    const t = otsuThreshold(hist);
    expect(t).toBeGreaterThanOrEqual(30);
    expect(t).toBeLessThan(220);
    expect(otsuThreshold(new Array(256).fill(0))).toBe(128);
  });

  it('estimates the skew of slanted text lines', () => {
    const width = 300;
    const height = 200;
    const draw = (degrees: number) => {
      const img = new Uint8Array(width * height);
      const slope = Math.tan((degrees * Math.PI) / 180);
      for (let base = 30; base < height - 20; base += 25) {
        for (let x = 20; x < width - 20; x++) {
          for (let t = 0; t < 3; t++) {
            const y = Math.round(base + (x - width / 2) * slope) + t;
            if (y >= 0 && y < height) img[y * width + x] = 1;
          }
        }
      }
      return img;
    };
    expect(estimateSkewAngle(draw(0), width, height)).toBe(0);
    expect(estimateSkewAngle(draw(3), width, height)).toBeCloseTo(3, 0);
    expect(estimateSkewAngle(draw(-4.5), width, height)).toBeCloseTo(-4.5, 0);
    expect(estimateSkewAngle(new Uint8Array(width * height), width, height)).toBe(0);
  });
});
