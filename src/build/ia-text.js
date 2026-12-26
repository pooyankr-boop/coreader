// src/build/ia-text.js — Archive.org DjVuXML fallback & cache for per-page IIIF text
//
// Some Archive.org books (notably Google-digitized scans in the Bierah
// collection) carry valid OCR in `<id>_djvu.xml`, while
// `iiif.archive.org/iiif/3/annotations/...` returns HTTP 500 Internal Server Error.
// Parsing `<OBJECT>` blocks from `<id>_djvu.xml` produces the exact same IIIF
// AnnotationPage shape (`{ items: [{ body, target: '...#xywh=x,y,w,h' }] }`),
// keeping the text column, image highlights, search, TTS and mic working.

const MAX_BOOKS = 6;
const MAX_XML_BYTES = 60 * 1024 * 1024;
const bookCache = new Map();   // cacheKey -> { slices: string[], at: number }
const inflight = new Map();    // cacheKey -> Promise<string[]>

function isArchiveHost(h) {
  h = String(h || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'archive.org' || h.endsWith('.archive.org');
}

function isPrivateHost(h) {
  h = String(h || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h.endsWith('.localhost') || h === '::1' ||
    /^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h) ||
    /^(fc|fd|fe80)/.test(h);
}

async function fetchArchiveText(url, timeoutMs) {
  let cur = url;
  for (let hop = 0; hop < 6; hop++) {
    const u = new URL(cur);
    if (isPrivateHost(u.hostname) || !isArchiveHost(u.hostname)) {
      throw new Error('Blocked host: ' + u.hostname);
    }
    const r = await fetch(cur, {
      redirect: 'manual',
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Coreader/1.0)' },
      signal: AbortSignal.timeout(timeoutMs || 30000)
    });
    if (r.status >= 300 && r.status < 400) {
      const loc = r.headers.get('location');
      if (!loc) throw new Error('Redirect without location');
      cur = new URL(loc, cur).href;
      continue;
    }
    if (!r.ok) {
      const err = new Error('HTTP ' + r.status);
      err.status = r.status;
      throw err;
    }
    const lenHeader = +(r.headers.get('content-length') || 0);
    if (lenHeader > MAX_XML_BYTES) {
      throw new Error('XML too large');
    }
    const txt = await r.text();
    if (txt.length > MAX_XML_BYTES) {
      throw new Error('XML too large');
    }
    return txt;
  }
  throw new Error('Too many redirects');
}

function splitObjectSlices(xml) {
  const slices = [];
  let pos = 0;
  while (true) {
    const start = xml.indexOf('<OBJECT', pos);
    if (start < 0) break;
    const nextChar = xml.charCodeAt(start + 7);
    if (nextChar !== 32 && nextChar !== 9 && nextChar !== 10 && nextChar !== 13 && nextChar !== 62) {
      pos = start + 7;
      continue;
    }
    const end = xml.indexOf('</OBJECT>', start);
    if (end < 0) break;
    slices.push(xml.slice(start, end + 9));
    pos = end + 9;
  }
  return slices;
}

async function discoverDjvuXmlUrl(id) {
  const metaUrl = 'https://archive.org/metadata/' + encodeURIComponent(id) + '/files';
  const raw = await fetchArchiveText(metaUrl, 15000);
  const j = JSON.parse(raw);
  const files = Array.isArray(j && j.result) ? j.result : [];
  const f = files.find((x) => x && typeof x.name === 'string' && /_djvu\.xml$/i.test(x.name));
  if (!f) throw new Error('No _djvu.xml in item metadata');
  return 'https://archive.org/download/' + encodeURIComponent(id) + '/' +
    f.name.split('/').map(encodeURIComponent).join('/');
}

async function getBookSlices(id, xmlUrl) {
  const key = xmlUrl || ('ia:' + id);
  const hit = bookCache.get(key);
  if (hit) {
    bookCache.delete(key);
    bookCache.set(key, hit);
    return hit.slices;
  }
  if (inflight.has(key)) return inflight.get(key);

  const p = (async () => {
    let xml = '';
    try {
      xml = await fetchArchiveText(xmlUrl, 35000);
    } catch (e) {
      if (id) {
        const discovered = await discoverDjvuXmlUrl(id);
        xml = await fetchArchiveText(discovered, 35000);
      } else {
        throw e;
      }
    }
    const slices = splitObjectSlices(xml);
    if (bookCache.size >= MAX_BOOKS) {
      const oldestKey = bookCache.keys().next().value;
      if (oldestKey) bookCache.delete(oldestKey);
    }
    bookCache.set(key, { slices, at: Date.now() });
    return slices;
  })();

  inflight.set(key, p);
  try {
    return await p;
  } finally {
    inflight.delete(key);
  }
}

function decodeXml(s) {
  if (!s || s.indexOf('&') < 0) return s || '';
  return String(s)
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => {
      const cp = parseInt(n, 10);
      return cp > 0 && cp <= 0x10FFFF ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => {
      const cp = parseInt(h, 16);
      return cp > 0 && cp <= 0x10FFFF ? String.fromCodePoint(cp) : '';
    });
}

function parseTarget(sp) {
  const annoUrl = sp.get('annoUrl') || '';
  let id = sp.get('id') || '';
  let xmlUrl = sp.get('xmlUrl') || '';
  let page = parseInt(sp.get('page') || '0', 10);
  const w = parseInt(sp.get('w') || '0', 10) || 0;
  const h = parseInt(sp.get('h') || '0', 10) || 0;

  if (annoUrl) {
    let u;
    try { u = new URL(annoUrl); } catch (e) { return null; }
    if (!isArchiveHost(u.hostname)) return null;
    const m = /^\/iiif\/3\/annotations\/([^/]+)\/(.+?)\/(\d+)\.json$/i.exec(u.pathname);
    if (m) {
      id = id || decodeURIComponent(m[1]);
      if (!xmlUrl) xmlUrl = 'https://archive.org/download/' + m[1] + '/' + m[2];
      if (!page) page = parseInt(m[3], 10);
    }
  }

  if (xmlUrl) {
    let u;
    try { u = new URL(xmlUrl); } catch (e) { return null; }
    if (!isArchiveHost(u.hostname)) return null;
  } else if (id) {
    if (!/^[A-Za-z0-9._-]+$/.test(id)) return null;
    xmlUrl = 'https://archive.org/download/' + encodeURIComponent(id) + '/' + encodeURIComponent(id + '_djvu.xml');
  } else {
    return null;
  }

  return { id, xmlUrl, page, w, h, annoUrl };
}

function pageSliceToAnnotation(slice, id, pageNum, canvasW, canvasH) {
  const items = [];
  if (!slice) {
    return {
      '@context': 'http://iiif.io/api/presentation/3/context.json',
      type: 'AnnotationPage',
      source: 'ia-djvuxml',
      items
    };
  }
  const tagEnd = slice.indexOf('>');
  const openTag = tagEnd > 0 ? slice.slice(0, tagEnd) : '';
  const wm = /\bwidth=["'](\d+)["']/i.exec(openTag);
  const hm = /\bheight=["'](\d+)["']/i.exec(openTag);
  const objW = wm ? +wm[1] : 0;
  const objH = hm ? +hm[1] : 0;
  const sx = (canvasW > 0 && objW > 0) ? (canvasW / objW) : 1;
  const sy = (canvasH > 0 && objH > 0) ? (canvasH / objH) : 1;

  const canvasTarget = 'https://iiif.archive.org/iiif/' + encodeURIComponent(id || 'ia') + '$' + Math.max(0, pageNum - 1) + '/canvas';
  const wordRe = /<WORD\b([^>]*)>([\s\S]*?)<\/WORD>/gi;
  let m;
  let n = 0;
  while ((m = wordRe.exec(slice)) !== null) {
    const rawText = decodeXml(m[2].replace(/<[^>]+>/g, '')).trim();
    if (!rawText) continue;
    n++;
    let target = canvasTarget;
    const cm = /\bcoords=["']([^"']+)["']/i.exec(m[1]);
    if (cm) {
      const pts = cm[1].split(/[,\s]+/).map(Number);
      if (pts.length >= 4 && pts.slice(0, 4).every(Number.isFinite)) {
        const xmin = Math.min(pts[0], pts[2]);
        const xmax = Math.max(pts[0], pts[2]);
        const ymin = Math.min(pts[1], pts[3]);
        const ymax = Math.max(pts[1], pts[3]);
        const x = Math.round(xmin * sx);
        const y = Math.round(ymin * sy);
        const w = Math.max(1, Math.round((xmax - xmin) * sx));
        const h = Math.max(1, Math.round((ymax - ymin) * sy));
        target = canvasTarget + '#xywh=' + x + ',' + y + ',' + w + ',' + h;
      }
    }
    items.push({
      id: canvasTarget + '/anno/' + n,
      type: 'Annotation',
      motivation: 'supplementing',
      body: { type: 'TextualBody', format: 'text/plain', value: rawText + ' ' },
      target
    });
  }

  return {
    '@context': 'http://iiif.io/api/presentation/3/context.json',
    type: 'AnnotationPage',
    source: 'ia-djvuxml',
    items
  };
}

function sliceToPlainText(slice) {
  if (!slice) return '';
  const out = [];
  const wordRe = /<WORD\b[^>]*>([\s\S]*?)<\/WORD>/gi;
  let m;
  while ((m = wordRe.exec(slice)) !== null) {
    const t = decodeXml(m[1].replace(/<[^>]+>/g, '')).trim();
    if (t) out.push(t);
  }
  return out.join(' ');
}

async function getIaPageAnnotation(sp) {
  const parsed = parseTarget(sp);
  if (!parsed || !parsed.page || parsed.page < 1) {
    const err = new Error('Bad parameters');
    err.statusCode = 400;
    throw err;
  }
  const slices = await getBookSlices(parsed.id, parsed.xmlUrl);
  const slice = slices[parsed.page - 1] || '';
  return pageSliceToAnnotation(slice, parsed.id, parsed.page, parsed.w, parsed.h);
}

async function getIaBookIndex(sp) {
  const parsed = parseTarget(sp);
  if (!parsed) {
    const err = new Error('Bad parameters');
    err.statusCode = 400;
    throw err;
  }
  const slices = await getBookSlices(parsed.id, parsed.xmlUrl);
  const pages = slices.map(sliceToPlainText);
  return { pageCount: pages.length, pages };
}

module.exports = {
  getIaPageAnnotation,
  getIaBookIndex,
  parseTarget
};
