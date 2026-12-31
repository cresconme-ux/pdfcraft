import { describe, it, expect } from 'vitest';
import { chunkPages, splitSentences, textItemsToString, tokenize, type PageText } from '@/lib/ai-assistant/text';
import {
  BM25Index,
  buildIndex,
  buildSystemPrompt,
  citedPages,
  extractActionItems,
  extractFacts,
  extractiveSummary,
  findPII,
  findPassages,
  formatPageRanges,
  ibanValid,
  luhnValid,
  offlineAnswer,
  parseRedactionList,
  selectContext,
  splitCitations,
  taskPrompt,
  type OfflineLabels,
} from '@/lib/ai-assistant/retrieval';

const PAGES: PageText[] = [
  {
    page: 1,
    text:
      'Construction Agreement. This agreement is made on 12 March 2025 between Alpha Builders Pvt Ltd and the Green Valley Foundation. ' +
      'The contractor shall construct a primary school building at the site. The total contract price is PKR 45,000,000.',
  },
  {
    page: 2,
    text:
      'Payment terms. The employer shall pay each interim payment certificate within 28 days of submission. ' +
      'Retention money of 5% is deducted from every interim payment. Mobilisation advance is 10% of the contract price.',
  },
  {
    page: 3,
    text:
      'Defects liability. The defects liability period is twelve months from the date of completion. ' +
      'The contractor must repair any defect notified during this period at its own cost. Bananas are yellow.',
  },
];

const LABELS: OfflineLabels = {
  summaryHeading: 'Summary',
  keyPointsHeading: 'Key points',
  actionItemsHeading: 'Action items',
  factsHeading: 'Facts',
  passagesHeading: 'Passages',
  noText: 'NO TEXT',
  noMatch: 'NO MATCH',
  noActionItems: 'NO ACTIONS',
  noFacts: 'NO FACTS',
  typeDate: 'Date',
  typeAmount: 'Amount',
  typeParty: 'Party',
  colType: 'Type',
  colValue: 'Value',
  colContext: 'Context',
  colPage: 'Page',
};

describe('text utilities', () => {
  it('splits sentences without breaking on abbreviations or decimals', () => {
    expect(splitSentences('Dr. Khan paid Rs. 3.5 million. He left at 5 p.m. today! Why?')).toEqual([
      'Dr. Khan paid Rs. 3.5 million.',
      'He left at 5 p.m. today!',
      'Why?',
    ]);
    expect(splitSentences('Visit example.com for details. Thanks.')).toEqual(['Visit example.com for details.', 'Thanks.']);
    expect(splitSentences('Heading\n\nFirst line\ncontinues here. Second.')).toEqual(['Heading', 'First line continues here.', 'Second.']);
    expect(splitSentences('')).toEqual([]);
  });

  it('tokenizes with stopword removal and light stemming', () => {
    expect(tokenize('The payments were delayed')).toEqual(['payment', 'delay']);
    expect(tokenize('The payments', { keepStopwords: true })).toEqual(['the', 'payment']);
    expect(tokenize('IPC-07 costs 3,500.50')).toEqual(['ipc-07', 'cost', '3,500.50']);
    expect(tokenize('合同 金額')).toEqual(['合', '同', '金', '額']);
  });

  it('chunks pages on sentence boundaries within the size limit', () => {
    const long = Array.from({ length: 40 }, (_, i) => `Sentence number ${i} talks about clause ${i}.`).join(' ');
    const chunks = chunkPages([{ page: 4, text: long }], { maxChars: 300 });
    expect(chunks.length).toBeGreaterThan(3);
    expect(chunks.every((c) => c.page === 4 && c.text.length <= 300 + 60)).toBe(true);
    expect(chunks.map((c) => c.id)).toEqual(chunks.map((_, i) => i));
    // overlap: the last sentence of one chunk opens the next
    expect(chunks[1].text.startsWith(chunks[0].text.split('. ').pop()!.replace(/\.$/, ''))).toBe(true);
    // a single over-long run is hard-wrapped
    const wrapped = chunkPages([{ page: 1, text: 'word '.repeat(400) }], { maxChars: 250 });
    expect(wrapped.every((c) => c.text.length <= 250)).toBe(true);
  });

  it('joins pdf.js text items into lines and paragraphs', () => {
    const items = [
      { str: 'Hello', transform: [1, 0, 0, 1, 0, 700], height: 10 },
      { str: 'world', transform: [1, 0, 0, 1, 40, 700], height: 10 },
      { str: 'next line docu-', transform: [1, 0, 0, 1, 0, 688], height: 10 },
      { str: 'ment', transform: [1, 0, 0, 1, 0, 676], height: 10 },
      { str: 'New paragraph', transform: [1, 0, 0, 1, 0, 600], height: 10 },
    ];
    expect(textItemsToString(items)).toBe('Hello world\nnext line document\n\nNew paragraph');
  });
});

describe('BM25', () => {
  const index = buildIndex(PAGES, 250);

  it('ranks the passage containing the query terms first', () => {
    const hits = index.search('retention money deducted', 3);
    expect(hits[0].chunk.page).toBe(2);
    expect(hits[0].chunk.text).toContain('Retention money');
    expect(hits[0].score).toBeGreaterThan(hits[hits.length - 1].score - 1e-9);
  });

  it('matches inflected forms and returns nothing for unknown terms', () => {
    expect(index.search('defect repairs')[0].chunk.page).toBe(3);
    expect(index.search('helicopter')).toEqual([]);
    expect(index.search('the of and')).toEqual([]);
    expect(new BM25Index([]).search('anything')).toEqual([]);
  });

  it('weights rare terms above common ones', () => {
    expect(index.idf('banana')).toBeGreaterThan(index.idf('contractor'));
  });

  it('finds passages with page citations and the best sentence', () => {
    const passages = findPassages(index, 'find where it says how long the defects liability period is');
    expect(passages[0].page).toBe(3);
    expect(passages[0].excerpt).toContain('twelve months');
  });
});

describe('extractive summary', () => {
  it('returns the requested number of sentences in reading order with pages', () => {
    const summary = extractiveSummary(PAGES, 3);
    expect(summary).toHaveLength(3);
    expect(summary.map((s) => s.index)).toEqual([...summary.map((s) => s.index)].sort((a, b) => a - b));
    expect(summary.every((s) => s.page >= 1 && s.page <= 3 && s.score > 0)).toBe(true);
    // the off-topic filler sentence is never chosen
    expect(summary.some((s) => s.text.includes('Bananas'))).toBe(false);
  });

  it('skips near-duplicate sentences and handles empty input', () => {
    const dup: PageText[] = [
      { page: 1, text: 'The contractor shall complete the works by June. The contractor shall complete the works by June. Payment follows the approved schedule of rates.' },
    ];
    const summary = extractiveSummary(dup, 3);
    expect(summary.filter((s) => s.text.startsWith('The contractor')).length).toBe(1);
    expect(extractiveSummary([{ page: 1, text: '' }])).toEqual([]);
  });
});

describe('facts and action items', () => {
  it('extracts dates, amounts and parties with pages', () => {
    const facts = extractFacts(PAGES);
    expect(facts).toContainEqual(expect.objectContaining({ kind: 'date', value: '12 March 2025', page: 1 }));
    expect(facts).toContainEqual(expect.objectContaining({ kind: 'amount', value: 'PKR 45,000,000', page: 1 }));
    expect(facts).toContainEqual(expect.objectContaining({ kind: 'amount', value: '5%', page: 2 }));
    expect(facts.some((f) => f.kind === 'party' && f.value.includes('Alpha Builders Pvt Ltd'))).toBe(true);
    expect(facts.some((f) => f.kind === 'party' && f.value.includes('Green Valley Foundation'))).toBe(true);
  });

  it('extracts obligations and deadlines', () => {
    const items = extractActionItems(PAGES);
    expect(items.some((s) => s.text.includes('within 28 days') && s.page === 2)).toBe(true);
    expect(items.some((s) => s.text.includes('must repair') && s.page === 3)).toBe(true);
    expect(items.some((s) => s.text.includes('Bananas'))).toBe(false);
  });
});

describe('PII detection', () => {
  it('validates card numbers and IBANs', () => {
    expect(luhnValid('4111111111111111')).toBe(true);
    expect(luhnValid('4111111111111112')).toBe(false);
    expect(luhnValid('1234')).toBe(false);
    expect(ibanValid('GB82 WEST 1234 5698 7654 32')).toBe(true);
    expect(ibanValid('GB82 WEST 1234 5698 7654 33')).toBe(false);
  });

  it('finds e-mails, phones, IBANs, cards, national IDs and dates of birth with pages', () => {
    const found = findPII([
      {
        page: 1,
        text:
          'Contact: jane.doe@example.co.uk or +92 300 1234567. Date of birth: 14/02/1988. ' +
          'CNIC 35202-1234567-1. Invoice 20250012345 dated 01/03/2025 for 1500000.',
      },
      {
        page: 2,
        text: 'Pay to IBAN GB82 WEST 1234 5698 7654 32, card 4111 1111 1111 1111. SSN 123-45-6789. Passport No: AB1234567.',
      },
    ]);
    const byReason = (reason: string) => found.filter((f) => f.reason === reason).map((f) => `${f.page}:${f.text}`);
    expect(byReason('email')).toEqual(['1:jane.doe@example.co.uk']);
    expect(byReason('phone')).toEqual(['1:+92 300 1234567']);
    expect(byReason('dateOfBirth')).toEqual(['1:14/02/1988']);
    expect(byReason('iban')).toEqual(['2:GB82 WEST 1234 5698 7654 32']);
    expect(byReason('card')).toEqual(['2:4111 1111 1111 1111']);
    expect(byReason('nationalId').sort()).toEqual(['1:35202-1234567-1', '2:123-45-6789', '2:AB1234567']);
    // ordinary invoice numbers, dates and amounts are left alone
    expect(found.some((f) => f.text.includes('20250012345') || f.text === '01/03/2025' || f.text === '1500000')).toBe(false);
    expect(found.map((f) => f.page)).toEqual([...found.map((f) => f.page)].sort((a, b) => a - b));
  });

  it('parses a model redaction list', () => {
    const list = parseRedactionList(
      'Here you go:\n- "John Smith" | p. 3 | personal name\n* jane@x.org | page 12 | e-mail address\n1. "a | b" | p. 1 | x\n- none\n- "John Smith" | p. 3 | duplicate'
    );
    expect(list).toEqual([
      { text: 'John Smith', page: 3, reason: 'personal name' },
      { text: 'jane@x.org', page: 12, reason: 'e-mail address' },
    ]);
    expect(parseRedactionList('none')).toEqual([]);
  });
});

describe('context selection and prompts', () => {
  const index = buildIndex(PAGES, 250);

  it('sends the whole document when it fits the budget', () => {
    const ctx = selectContext(PAGES, index, 'anything', 100000);
    expect(ctx.complete).toBe(true);
    expect(ctx.pages).toEqual([1, 2, 3]);
    expect(ctx.text).toContain('[Page 1]\nConstruction Agreement');
    expect(ctx.text).toContain('[Page 3]');
  });

  it('selects the most relevant pages within a tight budget, in page order', () => {
    const ctx = selectContext(PAGES, index, 'defects liability period repair', 260);
    expect(ctx.complete).toBe(false);
    expect(ctx.pages).toEqual([3]);
    expect(ctx.text.length).toBeLessThanOrEqual(300);
    expect(ctx.totalPages).toBe(3);

    const wider = selectContext(PAGES, index, 'retention money', 520);
    expect(wider.pages).toContain(2);
    expect(wider.pages).toEqual([...wider.pages].sort((a, b) => a - b));
    expect(wider.text.length).toBeLessThanOrEqual(520 + 60);
  });

  it('still returns context when there is no query', () => {
    const ctx = selectContext(PAGES, index, '', 300);
    expect(ctx.pages.length).toBeGreaterThan(0);
    expect(ctx.text).toMatch(/^\[Page \d+\]/);
  });

  it('system prompt demands page citations and marks partial context', () => {
    const full = buildSystemPrompt(selectContext(PAGES, index, '', 100000), 'contract.pdf');
    expect(full).toContain('[p. 12]');
    expect(full).toContain('contract.pdf');
    expect(full).toContain('<document>');
    expect(full).toContain('full text');
    const partial = buildSystemPrompt(selectContext(PAGES, index, 'defects liability', 260), 'contract.pdf');
    expect(partial).toContain('Only excerpts from pages 3');
  });

  it('task prompts carry page and language for translation', () => {
    expect(taskPrompt('translate', { page: 7, language: 'Urdu' })).toContain('page 7 into Urdu');
    expect(taskPrompt('redactions')).toContain('| p. N | reason');
    expect(taskPrompt('summary')).toContain('[p. 3]');
  });

  it('formats page ranges compactly', () => {
    expect(formatPageRanges([3, 1, 2, 7, 9, 10, 10])).toBe('1-3, 7, 9-10');
    expect(formatPageRanges([])).toBe('');
  });
});

describe('citations', () => {
  it('splits text into plain and citation segments', () => {
    const segments = splitCitations('Paid in 28 days [p. 2]. See also [pp. 3-5] and [page 9, 11].');
    expect(segments.filter((s) => s.type === 'citation').map((s) => s.pages)).toEqual([[2], [3, 4, 5], [9, 11]]);
    expect(segments.map((s) => s.text).join('')).toBe('Paid in 28 days [p. 2]. See also [pp. 3-5] and [page 9, 11].');
    expect(citedPages('a [p.4] b [p. 2] c [P. 4]')).toEqual([2, 4]);
    expect(splitCitations('no citations [1] here')).toEqual([{ type: 'text', text: 'no citations [1] here' }]);
  });
});

describe('offline answers', () => {
  const index = buildIndex(PAGES, 250);

  it('answers a question with cited passages', () => {
    const answer = offlineAnswer('question', PAGES, index, LABELS, { query: 'mobilisation advance percentage' });
    expect(answer).toContain('**Passages**');
    expect(answer).toContain('Mobilisation advance is 10%');
    expect(citedPages(answer)).toContain(2);
    expect(offlineAnswer('question', PAGES, index, LABELS, { query: 'helicopter' })).toBe('NO MATCH');
  });

  it('produces a cited summary, key points, action items and a facts table', () => {
    const summary = offlineAnswer('summary', PAGES, index, LABELS);
    expect(summary.startsWith('**Summary**')).toBe(true);
    expect(citedPages(summary).length).toBeGreaterThan(0);
    expect(offlineAnswer('keyPoints', PAGES, index, LABELS)).toContain('**Key points**');
    expect(offlineAnswer('actionItems', PAGES, index, LABELS)).toContain('[p. 2]');
    const facts = offlineAnswer('facts', PAGES, index, LABELS);
    expect(facts).toContain('| Type | Value | Context | Page |');
    expect(facts).toContain('| Amount | PKR 45,000,000 |');
  });

  it('reports documents without text', () => {
    const empty: PageText[] = [{ page: 1, text: '' }];
    expect(offlineAnswer('summary', empty, buildIndex(empty), LABELS)).toBe('NO TEXT');
    expect(offlineAnswer('actionItems', [{ page: 1, text: 'Bananas are yellow fruit grown in warm places.' }], index, LABELS)).toBe('NO ACTIONS');
  });
});
