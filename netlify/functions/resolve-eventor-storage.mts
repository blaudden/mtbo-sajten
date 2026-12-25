import type { Config } from '@netlify/functions';

const ALLOWED_STORAGE_ORIGINS: ReadonlyMap<string, string> = new Map([
  ['eventor-sweden-storage.orientering.se', 'https://eventor-sweden-storage.orientering.se'],
  ['eventor-norway-storage.orientering.se', 'https://eventor-norway-storage.orientering.se'],
  ['eventor-iof-storage.orientering.se', 'https://eventor-iof-storage.orientering.se'],
]);

const ALLOWED_EVENTOR_ORIGINS: ReadonlyMap<string, string> = new Map([
  ['eventor.orientering.se', 'https://eventor.orientering.se'],
  ['eventor.orientering.no', 'https://eventor.orientering.no'],
  ['eventor.orienteering.org', 'https://eventor.orienteering.org'],
  ['eventor.orienteering.asn.au', 'https://eventor.orienteering.asn.au'],
]);

const NO_CACHE_HEADERS = {
  'Cache-Control': 'no-cache, no-store, must-revalidate',
};

/**
 * Validates an Eventor document storage URL against the HTTPS host allowlist
 * and reconstructs it from a hardcoded origin and validated path segments.
 */
export function parseSafeStorageUrl(rawUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) {
    return null;
  }

  const safeOrigin = ALLOWED_STORAGE_ORIGINS.get(parsed.hostname.toLowerCase());
  if (!safeOrigin) {
    return null;
  }

  // Require /eventdocuments/<eventId>/<rest> and reject traversal or control characters
  const pathMatch = parsed.pathname.match(/^\/eventdocuments\/(\d+)\/(.+)$/i);
  if (!pathMatch) {
    return null;
  }

  const [, eventId, restPath] = pathMatch;
  if (/[\r\n\0\\]/.test(restPath)) {
    return null;
  }

  const rawSegments = restPath.split('/');
  const encodedSegments: string[] = [];
  for (const segment of rawSegments) {
    if (!segment) {
      return null;
    }
    let decodedSegment: string;
    try {
      decodedSegment = decodeURIComponent(segment);
    } catch {
      return null;
    }
    if (decodedSegment === '.' || decodedSegment === '..' || /[\r\n\0\\]/.test(decodedSegment)) {
      return null;
    }
    encodedSegments.push(encodeURIComponent(decodedSegment));
  }

  return `${safeOrigin}/eventdocuments/${eventId}/${encodedSegments.join('/')}`;
}

/**
 * Validates an Eventor event page URL against the HTTPS host allowlist
 * and reconstructs it from a hardcoded origin and numeric event ID.
 */
export function parseSafeEventorUrl(rawUrl: string): { safeUrl: string; eventId: string } | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) {
    return null;
  }

  const safeOrigin = ALLOWED_EVENTOR_ORIGINS.get(parsed.hostname.toLowerCase());
  if (!safeOrigin) {
    return null;
  }

  const eventIdMatch = parsed.pathname.match(/^\/Events\/Show\/(\d+)\/?$/i);
  if (!eventIdMatch) {
    return null;
  }

  const eventId = eventIdMatch[1];
  return {
    safeUrl: `${safeOrigin}/Events/Show/${eventId}`,
    eventId,
  };
}

export default async (request: Request) => {
  const requestUrl = new URL(request.url);
  const docUrlParam = requestUrl.searchParams.get('url');
  const eventorUrlParam = requestUrl.searchParams.get('eventorUrl');

  if (!docUrlParam || !eventorUrlParam) {
    return new Response('Missing parameters', {
      status: 400,
      headers: NO_CACHE_HEADERS,
    });
  }

  const safeDocUrl = parseSafeStorageUrl(docUrlParam);
  const parsedEventor = parseSafeEventorUrl(eventorUrlParam);

  if (!safeDocUrl || !parsedEventor) {
    return new Response('Invalid URL parameter', {
      status: 400,
      headers: NO_CACHE_HEADERS,
    });
  }

  const { safeUrl: safeEventorUrl } = parsedEventor;

  // Check if the original URL is valid using a fast HEAD request
  try {
    const checkResponse = await fetch(safeDocUrl, {
      method: 'HEAD',
      redirect: 'manual',
      signal: AbortSignal.timeout(3000),
    });

    if (checkResponse.ok) {
      console.log(`Live check: original document URL is valid. Redirecting: ${safeDocUrl}`);
      return new Response(null, {
        status: 302,
        headers: {
          Location: safeDocUrl,
          ...NO_CACHE_HEADERS,
        },
      });
    }
  } catch (e) {
    console.warn(`Live check HEAD request failed for ${safeDocUrl}:`, e);
  }

  const urlParts = safeDocUrl.split('/');
  const filename = urlParts[urlParts.length - 1];

  if (filename) {
    try {
      const eventorResponse = await fetch(safeEventorUrl, {
        redirect: 'manual',
        signal: AbortSignal.timeout(5000),
      });

      if (eventorResponse.ok) {
        const html = await eventorResponse.text();

        // Extract all Eventor storage URLs from the HTML
        const hrefRegex = /href="([^"]*eventdocuments\/\d+\/[^"]+)"/gi;
        const foundUrls: string[] = [];
        let match;
        while ((match = hrefRegex.exec(html)) !== null) {
          foundUrls.push(match[1]);
        }

        const targetFilename = decodeURIComponent(filename).toLowerCase();

        // Strategy A: Exact case-insensitive filename match
        let matchedUrl = foundUrls.find((u) => {
          try {
            const decoded = decodeURIComponent(u);
            const parts = decoded.split('/');
            const fname = parts[parts.length - 1].toLowerCase();
            return fname === targetFilename;
          } catch {
            return false;
          }
        });

        // Strategy B: Fallback substring match on the base filename
        if (!matchedUrl) {
          const dotIndex = targetFilename.lastIndexOf('.');
          const baseName = dotIndex !== -1 ? targetFilename.substring(0, dotIndex) : targetFilename;
          if (baseName.length > 2) {
            matchedUrl = foundUrls.find((u) => {
              try {
                const decoded = decodeURIComponent(u);
                const parts = decoded.split('/');
                const fname = parts[parts.length - 1].toLowerCase();
                return fname.includes(baseName);
              } catch {
                return false;
              }
            });
          }
        }

        if (matchedUrl) {
          // HTML entities might be encoded, decode them if needed and validate against allowlist
          const candidateUrl = matchedUrl.replace(/&amp;/g, '&');
          const safeNewDocUrl = parseSafeStorageUrl(candidateUrl);
          if (safeNewDocUrl) {
            console.log(`Resolved broken document URL ${safeDocUrl} to ${safeNewDocUrl} via Eventor page scraping`);
            return new Response(null, {
              status: 302,
              headers: {
                Location: safeNewDocUrl,
                ...NO_CACHE_HEADERS,
              },
            });
          }
        }
      }
    } catch (e) {
      console.error(`Failed to scrape Eventor event page ${safeEventorUrl}:`, e);
    }
  }

  // Fallback to Eventor event page
  console.log(
    `Could not resolve document URL ${safeDocUrl}. Redirecting to Eventor event page fallback: ${safeEventorUrl}`
  );
  return new Response(null, {
    status: 302,
    headers: {
      Location: safeEventorUrl,
      ...NO_CACHE_HEADERS,
    },
  });
};

export const config: Config = {
  path: '/api/resolve-eventor-storage',
};
