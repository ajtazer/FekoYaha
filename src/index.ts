import type { Env, RoomInfoPayload } from './types';
import { Room } from './room';
import { UploadBudget, uploadBudget } from './budget';
import {
  MAX_FILE_BYTES,
  cleanFileName,
  contentDisposition,
  isInlineMimeType,
  lookupFileType,
  newFileKey,
  parseRange,
  rangeBounds,
} from './files';

// Export the Durable Objects
export { Room, UploadBudget };

// A Worker has 128 MB of memory, and reading a form takes several times its size.
const MAX_FORM_BYTES = 20 * 1024 * 1024;
const SLOW_DOWN = 'Too many requests. Wait a minute and try again.';

// Keyword validation: lowercase, alphanumeric only, max 32 chars
const KEYWORD_REGEX = /^[a-z0-9]{1,32}$/;

function validateKeyword(keyword: string): boolean {
  return KEYWORD_REGEX.test(keyword);
}

// CORS headers for API requests
const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-File-Name, X-Room-Key',
};

const jsonError = (error: string, status = 400) =>
  new Response(JSON.stringify({ error }), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders },
  });

// Who a request counts against. A home gets a whole /64 of IPv6 addresses, so
// those count as one.
function clientAddress(request: Request): string {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (!ip.includes(':')) return ip;
  const [start, rest] = ip.split('::');
  const groups = start.split(':');
  if (rest !== undefined) groups.push('0', '0', '0', '0');
  return groups.slice(0, 4).join(':') + '::/64';
}

async function tooMany(limiter: RateLimit, action: string, address: string): Promise<boolean> {
  return !(await limiter.limit({ key: `${action}:${address}` })).success;
}

const routes = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const address = clientAddress(request);

    // Log all requests
    console.log(`[Worker] ${request.method} ${path}`);

    // Handle CORS preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders });
    }

    // Serve uploaded files from R2
    if (path.startsWith('/files/')) {
      const key = path.slice(7);

      // iPhones and Safari only play a video if they can fetch it in parts.
      const range = parseRange(request.headers.get('Range'));
      let object: R2ObjectBody | null;
      try {
        object = await env.BUCKET.get(key, { range });
      } catch (error) {
        // R2 throws when the range starts past the end of the file.
        const file = range && (await env.BUCKET.head(key));
        if (!range || !file || rangeBounds(range, file.size)) throw error;
        return new Response('Range not satisfiable', {
          status: 416,
          headers: { 'Content-Range': `bytes */${file.size}`, ...corsHeaders },
        });
      }

      if (!object) {
        return new Response('File not found', { status: 404 });
      }

      const headers = new Headers();
      object.writeHttpMetadata(headers);
      // No longer than the file itself is kept
      headers.set('Cache-Control', 'private, max-age=604800');
      headers.set('Access-Control-Allow-Origin', '*');
      headers.set('X-Content-Type-Options', 'nosniff');

      // Only media and PDFs open in the browser; everything else downloads.
      const name = object.customMetadata?.originalName || key.split('/').pop() || 'file';
      const disposition = isInlineMimeType(headers.get('Content-Type')) ? 'inline' : 'attachment';
      headers.set('Content-Disposition', contentDisposition(disposition, name));

      headers.set('Accept-Ranges', 'bytes');
      const bounds = range && rangeBounds(range, object.size);
      if (bounds) headers.set('Content-Range', `bytes ${bounds[0]}-${bounds[1]}/${object.size}`);

      return new Response(object.body, { status: bounds ? 206 : 200, headers });
    }

    // Admin API Routes
    if (path.startsWith('/api/admin')) {
      // Before the password check, so a right guess can't get past the limit.
      if (await tooMany(env.WRITE_LIMITER, 'admin', address)) return jsonError(SLOW_DOWN, 429);

      const auth = request.headers.get('Authorization');
      if (!auth || auth !== env.ADMIN_PASSWORD) {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json', ...corsHeaders },
        });
      }

      // List all rooms from KV
      if (path === '/api/admin/rooms' && request.method === 'GET') {
        const keys: KVNamespaceListKey<unknown>[] = [];
        let cursor: string | undefined;
        do {
          const list = await env.KV.list({ prefix: 'room:', cursor });
          keys.push(...list.keys);
          cursor = list.list_complete ? undefined : list.cursor;
        } while (cursor);

        // Rooms last used before the details were part of the list need a look-up
        // each. One request can only do 1,000, so past that just show the name.
        const rooms = await Promise.all(keys.map((k) => k.metadata ?? env.KV.get(k.name, 'json')
          .catch(() => ({ keyword: k.name.slice(5), createdAt: 0, lastActiveAt: 0 }))));
        return new Response(JSON.stringify({ rooms: rooms.filter(Boolean) }), {
          headers: { 'Content-Type': 'application/json', ...corsHeaders },
        });
      }

      // Administrative actions Proxy to DO
      if (path.startsWith('/api/admin/room/')) {
        const parts = path.split('/');
        const keyword = parts[4];
        if (!keyword) return new Response('Missing keyword', { status: 400 });

        const roomId = env.ROOMS.idFromName(keyword);
        const room = env.ROOMS.get(roomId);

        // Proxy the request to the Room Durable Object with /admin prefix
        const doUrl = new URL(request.url);
        doUrl.pathname = '/admin' + path.split('/room/' + keyword)[1];
        doUrl.searchParams.set('keyword', keyword);

        const response = await room.fetch(new Request(doUrl.toString(), {
          method: request.method,
          headers: request.headers,
          body: request.body,
        }));

        // Add CORS headers to the response
        const newResponse = new Response(response.body, response);
        Object.entries(corsHeaders).forEach(([k, v]) => newResponse.headers.set(k, v));
        return newResponse;
      }
    }

    // API routes
    if (path.startsWith('/api/room/')) {
      const parts = path.split('/');
      const keyword = parts[3];

      if (!keyword || (!validateKeyword(keyword) && keyword !== '__admin__')) {
        return new Response(JSON.stringify({ error: 'Invalid room keyword' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json', ...corsHeaders },
        });
      }

      // Creating and uploading cost the most and PINs can be guessed, so these
      // have a lower limit.
      const isWrite = ['create', 'upload-file', 'pin'].includes(parts[4]);
      if (await tooMany(isWrite ? env.WRITE_LIMITER : env.JOIN_LIMITER, isWrite ? parts[4] : 'join', address)) {
        return jsonError(SLOW_DOWN, 429);
      }

      const roomId = env.ROOMS.idFromName(keyword);
      const room = env.ROOMS.get(roomId);
      const roomInfo = async () => (await room.fetch(new Request('http://room/info', {
        headers: { 'X-Room-Key': request.headers.get('X-Room-Key') || '' },
      }))).json<RoomInfoPayload>();

      // Room info
      if (parts[4] === 'info' && request.method === 'GET') {
        const data = await roomInfo();
        return new Response(JSON.stringify(data), {
          headers: { 'Content-Type': 'application/json', ...corsHeaders },
        });
      }

      // Create room, or trade a private room's PIN for its key
      if ((parts[4] === 'create' || parts[4] === 'pin') && request.method === 'POST') {
        const options = await request.json<{ burnAfterHours?: unknown; pin?: unknown }>().catch(() => null);
        const response = await room.fetch(new Request(`http://room/${parts[4]}`, {
          method: 'POST',
          body: JSON.stringify({ keyword, burnAfterHours: options?.burnAfterHours, pin: options?.pin }),
          headers: { 'Content-Type': 'application/json' },
        }));

        const data = await response.json();
        return new Response(JSON.stringify(data), {
          status: response.status,
          headers: { 'Content-Type': 'application/json', ...corsHeaders },
        });
      }

      // WebSocket connection
      if (parts[4] === 'ws') {
        if (request.headers.get('Upgrade') !== 'websocket') {
          return new Response('Expected WebSocket', { status: 426 });
        }

        const wsUrl = new URL('http://room/ws');
        wsUrl.search = url.search;

        const cf = (request as any).cf;

        // Pass IP and CF metadata to DO via headers
        const headers = new Headers(request.headers);
        headers.set('X-Client-IP', address);
        if (cf) headers.set('X-Client-CF', JSON.stringify(cf));

        // Proxy the request to the Room Durable Object
        // Using a new Request with custom headers ensures metadata is passed along
        return room.fetch(new Request(wsUrl.toString(), {
          method: request.method,
          headers: headers,
        }));
      }

      // Claims space for a file, or explains why the room can't take it.
      const claimSpace = async (size: number, dryRun = false): Promise<Response | null> => {
        const info = await roomInfo();
        if (!info.exists) return jsonError('This room does not exist or was deleted.', 404);
        if (!info.mayEnter) return jsonError('This room is private.', 403);
        if (info.isLocked) return jsonError('Room is read-only.', 403);
        const problem = await uploadBudget(env).reserve(keyword, address, size, dryRun);
        if (problem) return jsonError(problem, 507);
        if (!dryRun) await room.fetch(new Request('http://room/expect-file'));
        return null;
      };

      // Step 1: check a file before uploading it, so that a refusal comes
      // before the wait and not after it.
      if (parts[4] === 'upload' && request.method === 'POST') {
        let body: { filename?: unknown; size?: unknown };
        try {
          body = await request.json();
        } catch {
          return jsonError('Invalid request body');
        }

        const filename = typeof body.filename === 'string' ? body.filename : '';
        const size = typeof body.size === 'number' ? body.size : 0;
        if (size <= 0 || size > MAX_FILE_BYTES) {
          return jsonError('File too large (max 100MB)');
        }

        const fileType = lookupFileType(filename);
        if (!fileType) {
          return jsonError("This file type isn't supported");
        }

        const refusal = await claimSpace(size, true);
        if (refusal) return refusal;

        // The key here is only advisory: upload-file always generates its own.
        const key = newFileKey(keyword, fileType.ext);
        return new Response(JSON.stringify({
          key,
          fileUrl: `/files/${key}`,
          uploadUrl: `/api/room/${keyword}/upload-file`,
        }), {
          headers: { 'Content-Type': 'application/json', ...corsHeaders },
        });
      }

      // Step 2: the actual upload. Everything is validated here, because a
      // client can call this endpoint directly and skip step 1.
      if (parts[4] === 'upload-file' && request.method === 'POST') {
        // The file is the request body and goes straight on to R2, so a big one
        // never has to fit in memory.
        let file: ReadableStream | Blob | null = request.body;
        let filename = request.headers.get('X-File-Name') || '';
        let size = Number(request.headers.get('Content-Length'));

        if (request.headers.get('Content-Type')?.startsWith('multipart/form-data')) {
          // Pages that were open before this changed still send a form.
          if (!size || size > MAX_FORM_BYTES) {
            return jsonError('Refresh the page to send a file this big.', 413);
          }
          const entry = await request.formData().then((form) => form.get('file'), () => null);
          if (!entry || typeof entry === 'string') {
            return jsonError('Missing file');
          }
          file = entry as File;
          filename = (entry as File).name;
          size = (entry as File).size;
        } else {
          try {
            filename = decodeURIComponent(filename);
          } catch {
            return jsonError('Invalid file name');
          }
        }

        if (!(size > 0 && size <= MAX_FILE_BYTES)) {
          return jsonError('File too large (max 100MB)');
        }

        const fileType = lookupFileType(filename);
        if (!fileType) {
          return jsonError("This file type isn't supported");
        }

        const refusal = await claimSpace(size);
        if (refusal) return refusal;

        // Never trust a client-supplied key: it could overwrite another file.
        const key = newFileKey(keyword, fileType.ext);
        const name = cleanFileName(filename);

        const stored = env.BUCKET.put(key, file, {
          httpMetadata: { contentType: fileType.mime },
          customMetadata: { originalName: name },
        });
        // waitUntil, because this also has to run when the sender disconnects.
        ctx.waitUntil(stored.catch(() => uploadBudget(env).release(keyword, address, size)));
        await stored;

        return new Response(JSON.stringify({
          success: true,
          fileUrl: `/files/${key}`,
          name,
          size,
          kind: fileType.kind,
        }), {
          headers: { 'Content-Type': 'application/json', ...corsHeaders },
        });
      }
    }

    return new Response('FekoYaha API is running. Point your frontend to this URL.', {
      status: 200,
      headers: { 'Content-Type': 'text/plain', ...corsHeaders }
    });
  },
};

export default {
  // Without this, a crash reaches the page as an unreadable "network error".
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      return await routes.fetch(request, env, ctx);
    } catch (error) {
      console.error('[Worker] Request failed:', error);
      return jsonError('Something went wrong. Please try again later.', 500);
    }
  },
};
