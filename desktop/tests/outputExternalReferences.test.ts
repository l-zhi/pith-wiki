import { describe, expect, it } from 'vitest';
import { externalReferenceFromRead } from '../src/engine/outputExternalReferences.js';

const response = (body: unknown) => ({ ok: true, body: JSON.stringify(body) });
const bookArgs = { api_name: '/book/bookmarklist', params: { bookId: 'book-1' } };
const book = { bookId: 'book-1', title: '如何把话说清楚' };
const document = { document_id: 'doc1', revision_id: 2, content: '# 工作进展\n\n整理后的正文' };
const documentArgs = { action: 'document', reference: 'https://team.feishu.cn/docx/doc1' };

describe('externalReferenceFromRead', () => {
  it('preserves a directed book read without inventing a link from its ID', () => {
    expect(externalReferenceFromRead('weread_gateway', bookArgs, response({ book, updated: [] })))
      .toEqual({ title: '如何把话说清楚', provider: 'weread' });
  });

  it('uses only the reader link actually returned with the matching book', () => {
    const url = 'https://weread.qq.com/web/reader/real-reader-id';
    expect(externalReferenceFromRead('weread_gateway', bookArgs, response({ book: { ...book, readerLink: url } })))
      .toEqual({ title: book.title, url, provider: 'weread' });
    expect(externalReferenceFromRead('weread_gateway', bookArgs, response({ book: { ...book, deepLink: 'weread://reader/book-1' } })))
      .toEqual({ title: book.title, provider: 'weread' });
  });

  it.each([
    'http://weread.qq.com/web/reader/id',
    'https://weread.qq.com.evil.example/web/reader/id',
    'https://evil.example/web/reader/id',
    'https://user:password@weread.qq.com/web/reader/id',
    'https://weread.qq.com:8443/web/reader/id',
    'https://weread.qq.com/web/reader/id\n',
    'https://weread.qq.com/web/reader/id%0A',
    'https://weread.qq.com/web/reader/id?access_token=private',
    'javascript:alert(1)',
    'weread://reader/book-1',
  ])('keeps the book title but omits an unsafe reader link: %s', readerLink => {
    expect(externalReferenceFromRead('weread_gateway', bookArgs, response({ book: { ...book, readerLink } })))
      .toEqual({ title: book.title, provider: 'weread' });
  });

  it.each(['/user/notebooks', '/shelf/sync', '/_list', '/review/list/mine'])('does not treat %s as a source read', api_name => {
    expect(externalReferenceFromRead('weread_gateway', { ...bookArgs, api_name }, response({ book }))).toBeUndefined();
  });

  it('requires exact requested and returned book identities and a title', () => {
    for (const invalidBook of [{ title: book.title }, { ...book, bookId: 'book-2' }, { ...book, bookId: 1 }, { ...book, title: '  ' }]) {
      expect(externalReferenceFromRead('weread_gateway', bookArgs, response({ book: invalidBook }))).toBeUndefined();
    }
    expect(externalReferenceFromRead('weread_gateway', { api_name: bookArgs.api_name }, response({ book }))).toBeUndefined();
  });

  it('uses a matching full document response and a trusted requested document URL', () => {
    expect(externalReferenceFromRead('lark_read', documentArgs, response(document)))
      .toEqual({ title: '工作进展', provider: 'lark', url: documentArgs.reference });
  });

  it('cleans a markdown heading and limits the displayed title to 200 characters', () => {
    const content = '# **[进展](https://example.com)** `摘要`\n\nDo not display the rest of the document';
    expect(externalReferenceFromRead('lark_read', documentArgs, response({ ...document, content }))?.title).toBe('进展 摘要');
    const title = '📕'.repeat(230);
    expect([...externalReferenceFromRead('weread_gateway', bookArgs, response({ book: { ...book, title } }))!.title]).toHaveLength(200);
    expect([...externalReferenceFromRead('lark_read', documentArgs, response({ ...document, title }))!.title]).toHaveLength(200);
  });

  it('does not expose body text as a title when there is no heading', () => {
    expect(externalReferenceFromRead('lark_read', { action: 'document', reference: 'doc1' },
      response({ ...document, content: 'This body is not a document title.' })))
      .toEqual({ title: '飞书文档', provider: 'lark' });
  });

  it('does not forward query credentials or a fragment from a document URL', () => {
    expect(externalReferenceFromRead('lark_read', { ...documentArgs, reference: `${documentArgs.reference}?token=private#secret` }, response(document)))
      .toEqual({ title: '工作进展', provider: 'lark', url: documentArgs.reference });
  });

  it('can use a matching returned document URL for a bare token without synthesizing one', () => {
    expect(externalReferenceFromRead('lark_read', { action: 'document', reference: 'doc1' },
      response({ ...document, title: '文档标题', url: 'https://team.larksuite.com/docx/doc1' })))
      .toEqual({ title: '文档标题', provider: 'lark', url: 'https://team.larksuite.com/docx/doc1' });
    expect(externalReferenceFromRead('lark_read', { action: 'document', reference: 'doc1' },
      response({ ...document, url: 'https://team.feishu.cn/docx/other' })))
      .toEqual({ title: '工作进展', provider: 'lark' });
  });

  it.each(['search', 'spaces', 'nodes', 'permission'])('does not treat lark %s as a document read', action => {
    expect(externalReferenceFromRead('lark_read', { ...documentArgs, action }, response(document))).toBeUndefined();
  });

  it.each([
    'https://team.feishu.cn/docx/other',
    'https://team.feishu.cn/wiki/node1',
    'https://team.feishu.cn.evil.example/docx/doc1',
    'https://user:password@team.feishu.cn/docx/doc1',
    'https://team.feishu.cn:8443/docx/doc1',
    'https://team.feishu.cn/docx/doc1\n',
    'https://team.feishu.cn/docx/doc1?token=%0A',
    'javascript:alert(1)',
  ])('does not infer a matching document from an invalid or different request: %s', reference => {
    expect(externalReferenceFromRead('lark_read', { ...documentArgs, reference }, response(document))).toBeUndefined();
  });

  it('rejects missing document content or invalid revision even when ok is true', () => {
    expect(externalReferenceFromRead('lark_read', documentArgs, response({ document_id: 'doc1', title: '候选' }))).toBeUndefined();
    expect(externalReferenceFromRead('lark_read', documentArgs, response({ ...document, revision_id: -1 }))).toBeUndefined();
  });

  it.each([{ errcode: 401 }, { code: 401 }, { error: 'failed' }, { error: { code: 401 } }])('rejects a business failure in an ok wrapper: %j', failure => {
    expect(externalReferenceFromRead('weread_gateway', bookArgs, response({ book, ...failure }))).toBeUndefined();
    expect(externalReferenceFromRead('lark_read', documentArgs, response({ ...document, ...failure }))).toBeUndefined();
  });

  it('requires a successful bounded JSON response from a known read tool', () => {
    for (const result of [undefined, { ok: false, body: JSON.stringify({ book }) }, { body: JSON.stringify({ book }) },
      { ok: true, body: '{"book":' }, { ok: true, body: ' '.repeat(2 * 1024 * 1024 + 1) },
      { ok: true, error: 'failed', body: JSON.stringify({ book }) }]) {
      expect(externalReferenceFromRead('weread_gateway', bookArgs, result)).toBeUndefined();
    }
    expect(externalReferenceFromRead('http_request', bookArgs, response({ book }))).toBeUndefined();
  });
});
