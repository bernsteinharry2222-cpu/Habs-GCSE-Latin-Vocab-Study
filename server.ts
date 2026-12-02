import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import AdmZip from 'adm-zip';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const HOST = '0.0.0.0';
const VOCAB_PATH = path.join(__dirname, 'data', 'vocab_data.json');

interface VocabWord {
  id: number;
  latin: string;
  grammar: string;
  pos: string;
  english: string;
  restricted?: boolean;
  categories?: string[];
  subtags?: string[];
}

interface VocabPayload {
  syllabus: Record<string, unknown>;
  words: VocabWord[];
}

const VOCAB_PAYLOAD: VocabPayload = JSON.parse(fs.readFileSync(VOCAB_PATH, 'utf-8'));
const WORDS: VocabWord[] = VOCAB_PAYLOAD.words || [];

// ==================== OCR / VOCAB MATCHING ENGINE ====================
function stripMacrons(text: string): string {
  return (text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function ocrConfusableNorm(word: string): string {
  let w = stripMacrons(word).toLowerCase();
  w = w.replace(/0/g, 'o').replace(/1/g, 'i').replace(/vv/g, 'w');
  w = w.replace(/rn/g, 'm').replace(/j/g, 'i');
  return w.replace(/[^a-z]/g, '');
}

function levenshteinBounded(a: string, b: string, maxDist: number): number {
  if (Math.abs(a.length - b.length) > maxDist) return maxDist + 1;
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const curr = [i];
    let minRow = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const val = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      curr.push(val);
      if (val < minRow) minRow = val;
    }
    if (minRow > maxDist) return maxDist + 1;
    prev = curr;
  }
  return prev[prev.length - 1];
}

const GRAMMAR_NOISE = new Set([
  'ablative', 'accusative', 'dative', 'genitive', 'indeclinable', 'plural',
  'singular', 'subjunctive', 'indicative', 'superlative', 'adverb', 'prefix',
  'used', 'also', 'with', 'verbs', 'compounds', 'home', 'rome', 'at', 'in',
  'and', 'sum', 'verb', 'noun', 'adjective', 'preposition', 'pronoun',
  'conjunction', 'deponent', 'irregular', 'particle', 'english', 'latin',
  'meaning', 'vocab', 'vocabulary', 'test', 'exam', 'wednesday', 'week',
  'list', 'gcse', 'ocr', 'page', 'name', 'date', 'score', 'marks', 'learn',
]);

const ENGLISH_STOPWORDS = new Set([
  'the', 'and', 'for', 'from', 'with', 'into', 'onto', 'that', 'this', 'then',
  'when', 'where', 'what', 'who', 'how', 'why', 'not', 'all', 'one', 'two',
  'some', 'more', 'most', 'very', 'much', 'many', 'also', 'too', 'out', 'off',
  'over', 'under', 'down', 'back', 'away', 'here', 'there', 'now', 'well',
  'good', 'bad', 'big', 'new', 'old', 'man', 'men', 'day', 'way', 'make',
  'take', 'give', 'come', 'have', 'hold', 'find', 'know', 'look', 'see',
  'say', 'tell', 'ask', 'call', 'keep', 'put', 'set', 'run', 'try', 'use',
  'work', 'live', 'love', 'like', 'want', 'feel', 'seem', 'hear', 'read',
  'write', 'send', 'lead', 'bring', 'carry', 'leave', 'turn', 'move', 'stand',
  'sit', 'lie', 'fall', 'die', 'kill', 'eat', 'drink', 'sleep', 'walk',
  'learn', 'test', 'exam', 'vocab', 'latin', 'english', 'list', 'words',
  'study', 'class', 'sheet', 'homework', 'wednesday', 'monday', 'tuesday',
  'thursday', 'friday', 'page', 'section', 'part', 'noun', 'verb', 'adverb',
  'adjective', 'pronoun', 'preposition', 'conjunction', 'plural', 'singular',
]);

const AMBIGUOUS_LATIN = new Set([
  'a', 'ab', 'ac', 'ad', 'an', 'ars', 'cum', 'cur', 'de', 'do', 'dum', 'e',
  'ea', 'ego', 'eo', 'et', 'ex', 'hic', 'iam', 'ibi', 'id', 'idem', 'in',
  'ira', 'ire', 'is', 'ita', 'ius', 'lux', 'me', 'mei', 'mos', 'mox', 'nam',
  'ne', 'nec', 'non', 'nos', 'num', 'pax', 'per', 'pes', 'plus', 'post',
  'pro', 'qui', 'quo', 're', 'res', 'rex', 'se', 'sed', 'si', 'sic', 'spes',
  'sto', 'sub', 'sui', 'sum', 'tam', 'te', 'tot', 'tu', 'tui', 'tum', 'ubi',
  'ut', 'via', 'vir', 'vis', 'vos', 'vox',
]);

function addToMap(map: Map<string, number[]>, key: string, id: number) {
  const existing = map.get(key);
  if (existing) {
    if (!existing.includes(id)) existing.push(id);
  } else {
    map.set(key, [id]);
  }
}

function buildMatcherIndices() {
  const unambigLatin = new Map<string, number[]>();
  const grammarForms = new Map<string, number[]>();
  const headwordAll = new Map<string, number[]>();
  const englishExact = new Map<string, number[]>();
  const fuzzyCandidates: Array<[string, string, number]> = [];
  const seenFuzzy = new Set<string>();

  for (const w of WORDS) {
    const wid = w.id;
    const latClean = stripMacrons(w.latin.toLowerCase());
    const latParts = latClean
      .split(/[,/]|(?:\.\.\.)/)
      .map((p) => p.replace(/^[\s\-?!.,()]+|[\s\-?!.,()]+$/g, ''))
      .filter(Boolean);

    for (const lp of latParts) {
      addToMap(headwordAll, lp, wid);
      if (lp.length >= 3 && !AMBIGUOUS_LATIN.has(lp) && !lp.includes(' ')) {
        addToMap(unambigLatin, lp, wid);
      }
      if (lp.length >= 5 && !lp.includes(' ')) {
        const nl = ocrConfusableNorm(lp);
        const key = `${nl}:${wid}`;
        if (!seenFuzzy.has(key)) {
          seenFuzzy.add(key);
          fuzzyCandidates.push([nl, lp, wid]);
        }
      }
    }

    const gramClean = stripMacrons((w.grammar || '').toLowerCase()).replace(/\([^)]*\)/g, ' ');
    for (const gp of gramClean.split(/[^a-z]+/)) {
      if (gp.length >= 4 && !GRAMMAR_NOISE.has(gp) && !AMBIGUOUS_LATIN.has(gp)) {
        addToMap(grammarForms, gp, wid);
        if (gp.length >= 6) {
          const ng = ocrConfusableNorm(gp);
          const key = `${ng}:${wid}`;
          if (!seenFuzzy.has(key)) {
            seenFuzzy.add(key);
            fuzzyCandidates.push([ng, gp, wid]);
          }
        }
      }
    }

    const engClean = (w.english || '').toLowerCase().replace(/\([^)]*\)/g, '');
    for (const ep of engClean.split(/[,;/]/)) {
      const epS = ep.replace(/^[\s?!.]+|[\s?!.]+$/g, '').replace(/\s+/g, ' ');
      if (epS.length >= 3) {
        addToMap(englishExact, epS, wid);
      }
    }
  }

  return { unambigLatin, grammarForms, headwordAll, englishExact, fuzzyCandidates };
}

const INDICES = buildMatcherIndices();

function disambiguateHomographs(cands: number[], lineLow: string): number[] {
  if (cands.length <= 1) return cands;
  const narrowed = cands.filter((wid) => {
    const w = WORDS[wid - 1];
    if (!w) return false;
    const gramLow = (w.grammar || '').toLowerCase();
    return (
      (w.pos && lineLow.includes(w.pos.toLowerCase())) ||
      (w.english || '')
        .toLowerCase()
        .split(',')
        .some((seg) => seg.trim().length >= 3 && lineLow.includes(seg.trim())) ||
      (lineLow.includes('ablative') && gramLow.includes('ablative')) ||
      (lineLow.includes('accusative') && gramLow.includes('accusative')) ||
      (lineLow.includes('subjunctive') && gramLow.includes('subjunctive')) ||
      (lineLow.includes('indicative') && gramLow.includes('indicative'))
    );
  });
  return narrowed.length ? narrowed : cands;
}

type MatchType = 'exact' | 'grammar' | 'english' | 'fuzzy';

function matchOcrWordsDetailed(rawText: string) {
  if (!rawText || !rawText.trim()) return { wordIds: [] as number[], matches: [] as Array<{ id: number; matchType: MatchType; matchedToken: string }> };
  const normText = stripMacrons(rawText);
  const bestMatch = new Map<number, { id: number; matchType: MatchType; matchedToken: string; priority: number }>();
  const PRIORITY: Record<MatchType, number> = { exact: 4, grammar: 3, english: 2, fuzzy: 1 };

  const record = (idList: number[], matchType: MatchType, token: string) => {
    const prio = PRIORITY[matchType];
    for (const wid of idList) {
      const cur = bestMatch.get(wid);
      if (!cur || prio > cur.priority) {
        bestMatch.set(wid, { id: wid, matchType, matchedToken: token, priority: prio });
      }
    }
  };

  const lines = normText
    .split(/[\r\n]+/)
    .map((ln) => ln.trim())
    .filter(Boolean);

  for (const line of lines) {
    const low = line.toLowerCase();
    if (low.includes('poenas do') || low.includes('poenas dare')) record([293], 'exact', 'poenas do');
    if (/\balii\b.*\balii\b/.test(low)) record([13], 'exact', 'alii ... alii');
    if (/\bet\s*\.\.\.\s*et\b/.test(low)) record([119], 'exact', 'et ... et');
    if (low.includes('nonne')) record([253], 'exact', 'nonne');

    let lineMatchedLatin = false;
    const cells = low
      .split(/[\t|:]|\s+-\s+|\s+=\s+/)
      .map((c) => c.replace(/^[\s\-•*0-9.)(\t"']+|[\s\-•*0-9.)(\t"']+$/g, ''));

    if (cells.length && cells[0]) {
      const first = cells[0].replace(/^[\s?!]+|[\s?!]+$/g, '');
      const csvFirst = first.split(',')[0].replace(/^[\s?!"']+|[\s?!"']+$/g, '');
      for (const cand of [first, csvFirst]) {
        const hit = INDICES.headwordAll.get(cand);
        if (hit) {
          record(disambiguateHomographs(hit, low), 'exact', cand);
          lineMatchedLatin = true;
        }
      }
    }

    const rawTokens = low.match(/[a-zA-Z01]+/g) || [];
    for (const rawTok of rawTokens) {
      const tok = rawTok.replace(/[^a-z]/g, '');
      const uHit = INDICES.unambigLatin.get(tok);
      if (uHit) {
        record(disambiguateHomographs(uHit, low), 'exact', tok);
        lineMatchedLatin = true;
        continue;
      }
      const gHit = INDICES.grammarForms.get(tok);
      if (gHit) {
        record(gHit, 'grammar', tok);
        lineMatchedLatin = true;
        continue;
      }

      const normTok = ocrConfusableNorm(rawTok);
      if (normTok.length >= 5 && !GRAMMAR_NOISE.has(normTok) && !ENGLISH_STOPWORDS.has(normTok)) {
        const maxD = normTok.length <= 7 ? 1 : 2;
        let bestD = maxD + 1;
        let bestWids: number[] = [];
        for (const [candNorm, _candRaw, wid] of INDICES.fuzzyCandidates) {
          if (Math.abs(candNorm.length - normTok.length) > maxD) continue;
          const c0 = candNorm[0];
          const n0 = normTok[0];
          if (c0 !== n0 && !((c0 === 'i' && n0 === 'l') || (c0 === 'l' && n0 === 'i'))) continue;
          const d = levenshteinBounded(normTok, candNorm, maxD);
          if (d < bestD) {
            bestD = d;
            bestWids = [wid];
          } else if (d === bestD && d <= maxD && !bestWids.includes(wid)) {
            bestWids.push(wid);
          }
        }
        if (bestD <= maxD && bestWids.length <= 2) {
          record(bestWids, bestD === 0 ? 'exact' : 'fuzzy', rawTok);
          lineMatchedLatin = true;
        }
      }
    }

    if (!lineMatchedLatin) {
      for (const cell of cells) {
        const cleanCell = cell.replace(/^[\s?!.]+|[\s?!.]+$/g, '').replace(/\s+/g, ' ');
        for (const ep of cleanCell.split(/[,;/]/)) {
          const epS = ep.trim();
          const eHit = INDICES.englishExact.get(epS);
          if (eHit && (epS.length >= 5 || epS.includes(' ')) && !ENGLISH_STOPWORDS.has(epS)) {
            record(eHit, 'english', epS);
          }
        }
      }
    }

    const alphaTokens = low.match(/[a-z]+/g) || [];
    const cleanedLine = low.replace(/^[\d.)•\-\s]+/, '').replace(/^[\s?!.]+|[\s?!.]+$/g, '');
    if (alphaTokens.length === 1 && INDICES.headwordAll.has(alphaTokens[0])) {
      record(disambiguateHomographs(INDICES.headwordAll.get(alphaTokens[0])!, low), 'exact', alphaTokens[0]);
    } else if (!lineMatchedLatin && alphaTokens.length <= 4) {
      if (INDICES.headwordAll.has(cleanedLine)) {
        record(disambiguateHomographs(INDICES.headwordAll.get(cleanedLine)!, low), 'exact', cleanedLine);
      } else if (INDICES.englishExact.has(cleanedLine) && !ENGLISH_STOPWORDS.has(cleanedLine)) {
        record(INDICES.englishExact.get(cleanedLine)!, 'english', cleanedLine);
      }
    }
  }

  const matches = Array.from(bestMatch.values())
    .sort((a, b) => a.id - b.id)
    .map(({ id, matchType, matchedToken }) => ({ id, matchType, matchedToken }));

  return {
    wordIds: matches.map((d) => d.id),
    matches,
  };
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function extractDocxText(buffer: Buffer): string {
  const zip = new AdmZip(buffer);
  const entry = zip.getEntry('word/document.xml');
  if (!entry) return '';
  const xml = entry.getData().toString('utf-8');
  const paras = xml.match(/<w:p\b[^>]*>[\s\S]*?<\/w:p>/g) || [];
  return paras
    .map((p) => {
      const texts = p.match(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g) || [];
      return texts
        .map((t) => decodeXmlEntities(t.replace(/<[^>]+>/g, '')))
        .join('')
        .trim();
    })
    .filter(Boolean)
    .join('\n');
}

function extractXlsxText(buffer: Buffer): string {
  const zip = new AdmZip(buffer);
  const sharedStrings: string[] = [];
  const ssEntry = zip.getEntry('xl/sharedStrings.xml');
  if (ssEntry) {
    const ssXml = ssEntry.getData().toString('utf-8');
    const sis = ssXml.match(/<si\b[^>]*>[\s\S]*?<\/si>/g) || [];
    for (const si of sis) {
      const ts = si.match(/<t\b[^>]*>([\s\S]*?)<\/t>/g) || [];
      sharedStrings.push(ts.map((t) => decodeXmlEntities(t.replace(/<[^>]+>/g, ''))).join(''));
    }
  }

  const outLines: string[] = [];
  const entries = zip
    .getEntries()
    .filter((e) => e.entryName.startsWith('xl/worksheets/sheet') && e.entryName.endsWith('.xml'))
    .sort((a, b) => a.entryName.localeCompare(b.entryName));

  for (const entry of entries) {
    const sheetXml = entry.getData().toString('utf-8');
    const rows = sheetXml.match(/<row\b[^>]*>[\s\S]*?<\/row>/g) || [];
    for (const row of rows) {
      const cells = row.match(/<c\b[^>]*>[\s\S]*?<\/c>/g) || [];
      const rowVals: string[] = [];
      for (const c of cells) {
        const isShared = /\bt="s"/.test(c);
        const vMatch = c.match(/<v>([\s\S]*?)<\/v>/);
        if (vMatch) {
          const val = isShared ? sharedStrings[Number(vMatch[1])] || '' : vMatch[1];
          rowVals.push(val);
        }
      }
      if (rowVals.some((x) => x.trim())) {
        outLines.push(rowVals.join('\t'));
      }
    }
  }
  return outLines.join('\n');
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '20mb' }));

  app.get('/healthz', (_req, res) => {
    res.json({ ok: true });
  });

  app.get('/api/vocab', (_req, res) => {
    res.json(VOCAB_PAYLOAD);
  });

  app.post('/api/extract-vocab', (req, res) => {
    try {
      const filename = String(req.body?.filename || 'upload.txt');
      let b64 = String(req.body?.dataBase64 || '');
      const pastedText = String(req.body?.text || '');

      let extractedText = '';
      if (pastedText && !b64) {
        extractedText = pastedText;
      } else if (b64) {
        if (b64.includes(',') && b64.trim().startsWith('data:')) {
          b64 = b64.split(',', 2)[1];
        }
        const fileBytes = Buffer.from(b64, 'base64');
        const ext = path.extname(filename).toLowerCase();

        if (['.txt', '.csv', '.tsv', '.md', '.json'].includes(ext)) {
          extractedText = fileBytes.toString('utf-8');
        } else if (ext === '.xlsx') {
          extractedText = extractXlsxText(fileBytes);
        } else if (ext === '.docx') {
          extractedText = extractDocxText(fileBytes);
        } else if (['.png', '.jpg', '.jpeg', '.webp', '.heic', '.tiff', '.bmp', '.pdf'].includes(ext)) {
          // Images are scanned client-side with Tesseract.js when server returns 0 words
          extractedText = '';
        } else {
          extractedText = fileBytes.toString('utf-8');
        }
      }

      const { wordIds, matches } = matchOcrWordsDetailed(extractedText);
      res.json({
        ok: true,
        wordIds,
        matches,
        count: wordIds.length,
        rawText: extractedText.slice(0, 4000),
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: err instanceof Error ? err.message : 'Failed to extract vocabulary' });
    }
  });

  const distDir = path.join(__dirname, 'dist');
  const hasBuiltDist = fs.existsSync(path.join(distDir, 'index.html'));
  const useViteDev = process.env.NODE_ENV === 'development' || (!hasBuiltDist && process.env.NODE_ENV !== 'production');

  if (useViteDev) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(distDir));
    app.use((_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, HOST, () => {
    console.log(`Habs GCSE Vocab List (2028 Exam) running on http://${HOST}:${PORT}`);
  });
}

startServer();
