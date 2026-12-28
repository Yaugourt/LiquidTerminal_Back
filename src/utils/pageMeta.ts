import * as cheerio from 'cheerio';

/** The `<title>` of a page and the `<meta>` values asked for, by `property` or `name`. */
export interface PageMeta {
  title: string | null;
  meta: Map<string, string>;
}

/** Longest value kept, before decoding. Far above any title, description or image address. */
const MAX_VALUE_LENGTH = 8_192;

/** Elements whose content is text, whatever it looks like, with what closes them. */
const RAW_TEXT_END = new Map(
  ['script', 'style', 'title', 'textarea', 'iframe', 'xmp', 'noembed', 'noframes'].map((name) => [name, new RegExp(`</${name}(?=[\\s/>])`, 'gi')])
);

const TAG_NAME = /[a-zA-Z][^\s/>]*/y;
const ATTRIBUTE_GAP = /[\s/]*/y;
const ATTRIBUTE_NAME = /[^\s/>][^\s/>=]*/y;
const ATTRIBUTE_EQUALS = /\s*=\s*/y;
const UNQUOTED_VALUE = /[^\s>]*/y;

function matchAt(pattern: RegExp, text: string, at: number): string | null {
  pattern.lastIndex = at;
  return pattern.exec(text)?.[0] ?? null;
}

/** Same decoding as a parsed document; `raw` is short and holds no tag, so the parse is too. */
function decodeAttribute(raw: string): string {
  return cheerio.load(`<meta content="${raw.replace(/"/g, '&quot;')}">`)('meta').attr('content') ?? '';
}

function decodeText(raw: string): string {
  return cheerio.load(`<title>${raw.replace(/</g, '&lt;')}</title>`)('title').text();
}

/** Attributes of the tag whose name ends at `at`, and where the tag ends; null when the page ends inside it. */
function readAttributes(html: string, at: number): { attributes: Map<string, string>; end: number } | null {
  const attributes = new Map<string, string>();
  let i = at;
  for (;;) {
    i += matchAt(ATTRIBUTE_GAP, html, i)?.length ?? 0;
    if (i >= html.length) return null;
    if (html[i] === '>') return { attributes, end: i + 1 };

    const name = matchAt(ATTRIBUTE_NAME, html, i) ?? html[i];
    i += name.length;
    let value = '';
    const equals = matchAt(ATTRIBUTE_EQUALS, html, i);
    if (equals !== null) {
      i += equals.length;
      const quote = html[i];
      if (quote === '"' || quote === "'") {
        const close = html.indexOf(quote, i + 1);
        if (close === -1) return null;
        value = html.slice(i + 1, close);
        i = close + 1;
      } else {
        value = matchAt(UNQUOTED_VALUE, html, i) ?? '';
        i += value.length;
      }
    }
    // As in a browser, the first of two attributes of the same name wins.
    const key = name.toLowerCase();
    if (!attributes.has(key)) attributes.set(key, value.slice(0, MAX_VALUE_LENGTH));
  }
}

/**
 * Reads the title and the `wanted` metas of a page in one pass, without building its tree. The page is chosen by a
 * visitor: the time spent must follow its size and nothing else, so every step moves forward and none looks back.
 */
export function readPageMeta(html: string, wanted: readonly string[]): PageMeta {
  const meta = new Map<string, string>();
  let title: string | null = null;
  let i = html.indexOf('<');

  while (i !== -1) {
    const next = html[i + 1];
    if (next === '!' || next === '?') {
      const comment = html.startsWith('<!--', i);
      const end = comment ? html.indexOf('-->', i + 4) : html.indexOf('>', i + 2);
      if (end === -1) break;
      i = html.indexOf('<', end + 1);
      continue;
    }

    const rawName = matchAt(TAG_NAME, html, i + 1);
    if (rawName === null) {
      i = html.indexOf('<', i + 1);
      continue;
    }
    const name = rawName.toLowerCase();
    const tag = readAttributes(html, i + 1 + rawName.length);
    if (!tag) break;
    let end = tag.end;

    if (name === 'meta') {
      const content = tag.attributes.get('content');
      if (content?.trim()) {
        for (const key of [tag.attributes.get('property'), tag.attributes.get('name')]) {
          if (key && wanted.includes(key) && !meta.has(key)) meta.set(key, content);
        }
      }
    }
    const close = RAW_TEXT_END.get(name);
    if (close) {
      close.lastIndex = end;
      const found = close.exec(html);
      const text = html.slice(end, found ? found.index : html.length);
      if (name === 'title' && title === null && text.trim()) title = decodeText(text.slice(0, MAX_VALUE_LENGTH)).trim();
      if (!found) break;
      end = found.index + 1;
    }
    i = html.indexOf('<', end);
  }

  for (const [key, value] of meta) meta.set(key, decodeAttribute(value).trim());
  return { title: title || null, meta };
}
