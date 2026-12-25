import assert from 'node:assert/strict';
import handler, { parseSafeEventorUrl, parseSafeStorageUrl } from '../netlify/functions/resolve-eventor-storage.mts';

async function runTests() {
  // 1. Valid storage URLs across SWE, NOR, and IOF hosts (including spaces, Swedish chars, and slashes in filenames)
  assert.equal(
    parseSafeStorageUrl('https://eventor-sweden-storage.orientering.se/eventdocuments/54361/abc-123/PM.pdf'),
    'https://eventor-sweden-storage.orientering.se/eventdocuments/54361/abc-123/PM.pdf'
  );
  assert.equal(
    parseSafeStorageUrl('https://eventor-norway-storage.orientering.se/eventdocuments/1234/uuid/Bulletin 1.pdf'),
    'https://eventor-norway-storage.orientering.se/eventdocuments/1234/uuid/Bulletin%201.pdf'
  );
  assert.equal(
    parseSafeStorageUrl(
      'https://eventor-iof-storage.orientering.se/eventdocuments/8277/0482cdcd-e230-4056-842c-bcdf917edbcf/Presentation TOM Middle distance.Pdf'
    ),
    'https://eventor-iof-storage.orientering.se/eventdocuments/8277/0482cdcd-e230-4056-842c-bcdf917edbcf/Presentation%20TOM%20Middle%20distance.Pdf'
  );
  assert.equal(
    parseSafeStorageUrl(
      'https://eventor-sweden-storage.orientering.se/eventdocuments/46234/uuid/PM uppdaterad 12/10.pdf'
    ),
    'https://eventor-sweden-storage.orientering.se/eventdocuments/46234/uuid/PM%20uppdaterad%2012/10.pdf'
  );

  // 2. Rejected storage URLs (SSRF, open redirect, non-HTTPS, credentials, ports, traversal)
  const invalidStorageUrls = [
    'http://eventor-sweden-storage.orientering.se/eventdocuments/123/uuid/PM.pdf',
    'http://169.254.169.254/latest/meta-data/',
    'http://127.0.0.1:8080/eventdocuments/123/uuid/PM.pdf',
    'https://evil.com/eventdocuments/123/uuid/PM.pdf',
    'https://eventor-sweden-storage.orientering.se.evil.com/eventdocuments/123/uuid/PM.pdf',
    'https://eventor-sweden-storage.orientering.se@evil.com/eventdocuments/123/uuid/PM.pdf',
    'https://eventor-sweden-storage.orientering.se:8443/eventdocuments/123/uuid/PM.pdf',
    'https://eventor-sweden-storage.orientering.se/other/123/PM.pdf',
    'https://eventor-sweden-storage.orientering.se/eventdocuments/123/../../secret',
    'https://eventor-sweden-storage.orientering.se/eventdocuments/123/%2e%2e/secret',
    'not-a-url',
  ];
  for (const url of invalidStorageUrls) {
    assert.equal(parseSafeStorageUrl(url), null, `Expected storage URL to be rejected: ${url}`);
  }

  // 3. Valid Eventor event page URLs
  assert.deepEqual(parseSafeEventorUrl('https://eventor.orientering.se/Events/Show/54361'), {
    safeUrl: 'https://eventor.orientering.se/Events/Show/54361',
    eventId: '54361',
  });
  assert.deepEqual(parseSafeEventorUrl('https://eventor.orientering.no/Events/Show/12345/'), {
    safeUrl: 'https://eventor.orientering.no/Events/Show/12345',
    eventId: '12345',
  });
  assert.deepEqual(parseSafeEventorUrl('https://eventor.orienteering.org/Events/Show/8277'), {
    safeUrl: 'https://eventor.orienteering.org/Events/Show/8277',
    eventId: '8277',
  });
  assert.deepEqual(parseSafeEventorUrl('https://eventor.orienteering.asn.au/Events/Show/23066'), {
    safeUrl: 'https://eventor.orienteering.asn.au/Events/Show/23066',
    eventId: '23066',
  });

  // 4. Rejected Eventor event page URLs
  const invalidEventorUrls = [
    'http://eventor.orientering.se/Events/Show/54361',
    'https://evil.com/Events/Show/54361',
    'https://eventor.orientering.se.evil.com/Events/Show/54361',
    'https://eventor.orientering.se/Admin/Secrets',
    'https://eventor.orientering.se/Events/Show/54361/extra',
    'https://eventor.orientering.se:444/Events/Show/54361',
    'https://user:pass@eventor.orientering.se/Events/Show/54361',
  ];
  for (const url of invalidEventorUrls) {
    assert.equal(parseSafeEventorUrl(url), null, `Expected Eventor URL to be rejected: ${url}`);
  }

  // 5. End-to-end handler tests with mocked fetch
  const originalFetch = globalThis.fetch;
  try {
    let fetchCalls: Array<{ url: string; init?: RequestInit }> = [];

    // 5a. Disallowed URL returns 400 and never invokes fetch
    globalThis.fetch = async (input, init) => {
      fetchCalls.push({ url: String(input), init });
      return new Response(null, { status: 200 });
    };

    const ssrfReq = new Request(
      'https://mountainbikeorientering.se/api/resolve-eventor-storage?url=http%3A%2F%2F169.254.169.254%2Flatest%2Fmeta-data%2F&eventorUrl=https%3A%2F%2Feventor.orientering.se%2FEvents%2FShow%2F54361'
    );
    const ssrfRes = await handler(ssrfReq);
    assert.equal(ssrfRes.status, 400);
    assert.equal(fetchCalls.length, 0, 'fetch must not be called for disallowed URLs');

    // 5b. Valid storage URL with 200 HEAD redirects to reconstructed safe URL and disables redirects on fetch
    const validDoc = 'https://eventor-sweden-storage.orientering.se/eventdocuments/54361/old-uuid/PM.pdf';
    const validEventor = 'https://eventor.orientering.se/Events/Show/54361';
    const okReq = new Request(
      `https://mountainbikeorientering.se/api/resolve-eventor-storage?url=${encodeURIComponent(validDoc)}&eventorUrl=${encodeURIComponent(validEventor)}`
    );
    const okRes = await handler(okReq);
    assert.equal(okRes.status, 302);
    assert.equal(okRes.headers.get('Location'), validDoc);
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, validDoc);
    assert.equal(fetchCalls[0].init?.method, 'HEAD');
    assert.equal(fetchCalls[0].init?.redirect, 'manual');

    // 5c. 404 HEAD scrapes Eventor page and redirects to validated replacement storage URL
    fetchCalls = [];
    const replacementDoc = 'https://eventor-sweden-storage.orientering.se/eventdocuments/54361/new-uuid/PM.pdf';
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      fetchCalls.push({ url, init });
      if (init?.method === 'HEAD') {
        return new Response(null, { status: 404 });
      }
      return new Response(`<a href="${replacementDoc}">PM</a>`, { status: 200 });
    };
    const scrapedRes = await handler(okReq);
    assert.equal(scrapedRes.status, 302);
    assert.equal(scrapedRes.headers.get('Location'), replacementDoc);
    assert.equal(fetchCalls.length, 2);
    assert.equal(fetchCalls[0].url, validDoc);
    assert.equal(fetchCalls[1].url, validEventor);
    assert.equal(fetchCalls[1].init?.redirect, 'manual');

    // 5d. Poisoned link on disallowed host in scraped HTML falls back safely to Eventor event page
    globalThis.fetch = async (_input, init) => {
      if (init?.method === 'HEAD') {
        return new Response(null, { status: 404 });
      }
      return new Response('<a href="https://evil.com/eventdocuments/54361/new-uuid/PM.pdf">PM</a>', { status: 200 });
    };
    const fallbackRes = await handler(okReq);
    assert.equal(fallbackRes.status, 302);
    assert.equal(fallbackRes.headers.get('Location'), validEventor);
  } finally {
    globalThis.fetch = originalFetch;
  }

  console.log('SUCCESS: All resolve-eventor-storage URL validation and SSRF/redirect tests passed.');
}

await runTests();
