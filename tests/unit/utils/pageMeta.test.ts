import { readPageMeta } from '../../../src/utils/pageMeta';

const WANTED = ['og:title', 'og:image', 'description'];
const read = (html: string) => {
  const page = readPageMeta(html, WANTED);
  return { title: page.title, ...Object.fromEntries(page.meta) };
};

describe('readPageMeta', () => {
  it('reads the title and the metas asked for, by property or by name', () => {
    expect(
      read(`<!DOCTYPE html><html><head><meta charset="utf-8"><TITLE> A page </TITLE>
        <meta property="og:title" content="Shared title"/><META NAME='description' CONTENT='In short'>
        <meta content=https://example.com/a.png property=og:image><meta name="keywords" content="unused"></head></html>`)
    ).toEqual({ title: 'A page', 'og:title': 'Shared title', description: 'In short', 'og:image': 'https://example.com/a.png' });
  });

  it('decodes a value as a browser does', () => {
    expect(read('<title>Q&amp;A &lt;b&gt; &#8364;</title><meta property="og:image" content="/i?a=1&amp;b=2&copy=3"><meta name=description content=\'say "hi"\'>')).toEqual({
      title: 'Q&A <b> €',
      'og:image': '/i?a=1&b=2&copy=3',
      description: 'say "hi"',
    });
  });

  it('keeps the first value that says something', () => {
    expect(read('<meta name=description content=" "><meta name=description content=one content=other><meta name=description content=two><title></title><title>T</title>')).toEqual({
      title: 'T',
      description: 'one',
    });
  });

  it('is not fooled by tags inside comments, scripts or attributes', () => {
    expect(
      read(`<!-- <title>no</title> --><script>"<title>no</title>"</script><a title="<title>no</title>" b='>'></a>
        <textarea><meta name=description content=no></textarea><title>yes</title>`)
    ).toEqual({ title: 'yes' });
  });

  it('returns what it has when the page stops anywhere', () => {
    const page = '<title>T</title><meta name="description" content="D"><!-- c --><script>x</script><p a="b">';
    for (let end = 0; end <= page.length; end++) expect(() => read(page.slice(0, end))).not.toThrow();
    expect(read(`${page}<meta property="og:title" content="cut`)).toEqual({ title: 'T', description: 'D' });
    expect(read('')).toEqual({ title: null });
  });

  it.each(['<div>', '<b>', '<', '<a', '<!--', '<!', '<a b="', '<title>', '<title></title', 'a ', '<meta name=description content=x>'])(
    'reads 2 MB of %j in a time that follows the size only',
    (piece) => {
      const html = piece.repeat(Math.floor((2 * 1024 * 1024) / piece.length));
      const started = Date.now();
      readPageMeta(html, WANTED);
      readPageMeta(`<p ${html}`, WANTED);
      expect(Date.now() - started).toBeLessThan(5_000);
    }
  );
});
