import { createHash } from 'node:crypto';
import type { Env, Message, WSMessage, RoomMetadata, MessageType, MessagePayload } from './types';
import { uploadBudget } from './budget';
import { FILE_KINDS, MAX_FILE_BYTES, cleanFileName, isRoomFileUrl } from './files';

const MAX_MESSAGE_CHARS = 10_000;
// Nothing a client sends comes close to this, so bigger frames aren't even read.
const MAX_FRAME_CHARS = 100_000;
// The history is stored as one value, and a value can't be larger than 2 MB.
const MAX_HISTORY_BYTES = 1_800_000;
const MAX_CONNECTIONS = 200;
// A connection can send 20 messages at once, then one every two seconds.
const BURST = 20;
const REFILL_MS = 2000;
const LIST_UPDATE_MS = 10 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const BURN_AFTER_HOURS = [1, 24, 7 * 24];
// Trying every six-digit PIN takes over a year at this rate.
// ponytail: someone can use these up on purpose, and then nobody new gets in for
// an hour. People who joined before have the key and aren't affected.
const MAX_WRONG_PINS_PER_HOUR = 100;

const UUID_REGEX = /^[0-9a-f-]{36}$/;

interface ClientLocation {
  city?: string;
  country?: string;
  region?: string;
  colo?: string;
}

function pickLocation(raw: string | null): ClientLocation | null {
  if (!raw) return null;
  try {
    const cf = JSON.parse(raw);
    const field = (value: unknown) => (typeof value === 'string' ? value.slice(0, 64) : undefined);
    return { city: field(cf.city), country: field(cf.country), region: field(cf.region), colo: field(cf.colo) };
  } catch {
    return null;
  }
}

// How to get into a private room. The PIN itself is never stored.
interface Access {
  key: string;
  pinHash: string;
}

const hashPin = (key: string, pin: unknown) => createHash('sha256').update(key + pin).digest('hex');

interface ConnectedClient {
  id: string;
  nickname: string;
  color: string;
  joinedAt: number;
  ip: string;
  ua: string;
  cf: any;
  // How many more messages this connection may send, as of sentAt.
  left?: number;
  sentAt?: number;
}

export class Room implements DurableObject {
  private state: DurableObjectState;
  private env: Env;
  private messages: Message[] = [];
  private metadata: RoomMetadata | null = null;
  private isLocked: boolean = false;
  // Whether R2 can have files of this room. Unknown for rooms older than this.
  private hasFiles?: boolean;
  private access: Access | null = null;
  private pinTries = { wrong: 0, until: 0 };
  private queue: Promise<void> = Promise.resolve();
  private listing: Promise<void> = Promise.resolve();

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;

    // Answered without waking the room up
    this.state.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'));

    // Load persisted data on initialization
    this.state.blockConcurrencyWhile(async () => {
      const stored = await this.state.storage.get<Message[]>('messages');
      if (stored) {
        // Rooms used to store these, which pushed the real messages out.
        this.messages = stored.filter((m) => m.type !== 'system' || !/ (joined|left) the room$/.test(m.content));
      }

      const meta = await this.state.storage.get<RoomMetadata>('metadata');
      if (meta) {
        this.metadata = meta;
      }

      const locked = await this.state.storage.get<boolean>('isLocked');
      if (locked !== undefined) {
        this.isLocked = locked;
      }

      this.hasFiles = await this.state.storage.get<boolean>('hasFiles');
      this.access = (await this.state.storage.get<Access>('access')) ?? null;
      this.pinTries = (await this.state.storage.get<typeof this.pinTries>('pinTries')) ?? this.pinTries;

      // Rooms used to keep the address and location of everyone who ever joined.
      if (await this.state.storage.get('allParticipants')) {
        await this.state.storage.delete('allParticipants');
      }
    });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // The alarm can be late, and nobody gets to see a room after its time.
    if (this.metadata?.burnsAt && Date.now() >= this.metadata.burnsAt) await this.alarm();

    // Log all Durable Object requests
    console.log(`[Room:${this.metadata?.keyword || 'new'}] ${request.method} ${url.pathname}`);

    // Admin commands
    if (url.pathname.startsWith('/admin/')) {
      return this.handleAdminRequest(request, url);
    }

    // Handle room info request
    if (url.pathname === '/info') {
      console.log(`[Room] Info requested - exists: ${this.metadata !== null}`);
      return this.handleRoomInfo(request.headers.get('X-Room-Key'));
    }

    // Trade a private room's PIN for its key
    if (url.pathname === '/pin') {
      return this.handlePin(request);
    }

    // A file is about to be stored, so there will be something to delete
    if (url.pathname === '/expect-file') {
      if (this.metadata && !this.hasFiles) {
        this.hasFiles = true;
        await this.state.storage.put('hasFiles', true);
      }
      return new Response(null, { status: 204 });
    }

    // Handle WebSocket upgrade
    if (request.headers.get('Upgrade') === 'websocket') {
      console.log(`[Room] WebSocket connection requested`);
      return this.handleWebSocket(request, url);
    }

    // Handle room creation
    if (request.method === 'POST' && url.pathname === '/create') {
      console.log(`[Room] Room creation requested`);
      return this.handleCreate(request);
    }

    return new Response('Not Found', { status: 404 });
  }

  private async handleAdminRequest(request: Request, url: URL): Promise<Response> {
    const action = url.pathname.slice(7); // After "/admin/"
    // From the URL, because a room that is already half deleted has no metadata.
    const keyword = url.searchParams.get('keyword')!;

    switch (action) {
      case 'info':
        return new Response(JSON.stringify({
          metadata: this.metadata,
          messages: this.messages,
          isLocked: this.isLocked,
          // Only people who are connected right now; nothing about anyone else is kept.
          participants: this.people().map(({ nickname, color, joinedAt, ip, ua, cf }) => ({
            nickname,
            color,
            firstJoinedAt: joinedAt,
            lastSeenAt: Date.now(),
            ip,
            ua,
            cf,
            isOnline: true
          }))
        }), { headers: { 'Content-Type': 'application/json' } });

      case 'clear':
        await this.saveMessages([]);
        this.broadcast({ type: 'history', payload: { messages: [] } });
        await this.deleteFiles(keyword);
        return new Response(JSON.stringify({ success: true }));

      case 'lock':
        this.isLocked = !this.isLocked;
        await this.state.storage.put('isLocked', this.isLocked);

        // Broadcast both a system message AND a status update
        this.announce(`Room has been ${this.isLocked ? 'locked (read-only)' : 'unlocked'} by admin`);
        this.broadcast(this.status());

        return new Response(JSON.stringify({ success: true, isLocked: this.isLocked }));

      case 'delete':
        await this.purge(keyword, 'This room has been deleted by an administrator.');
        return new Response(JSON.stringify({ success: true }));

      default:
        return new Response('Unknown admin action', { status: 400 });
    }
  }

  // The room's time is up.
  async alarm(): Promise<void> {
    if (this.metadata?.burnsAt) await this.purge(this.metadata.keyword, 'This room has burned. Everything in it was deleted.');
  }

  // Removes every trace of the room. The files go first and its place in the
  // admin's list goes last, so when something fails halfway it can be done again.
  // ponytail: a file that is still uploading is missed. It expires within 7 days.
  private async purge(keyword: string, reason: string): Promise<void> {
    await this.state.blockConcurrencyWhile(async () => {
      this.broadcast({ type: 'error', payload: { message: reason } });
      this.state.getWebSockets().forEach(ws => {
        try { ws.close(1000, 'Room deleted'); } catch (e) { }
      });
      await this.deleteFiles(keyword);
      await this.listing;
      this.messages = [];
      this.metadata = null;
      this.isLocked = false;
      this.hasFiles = undefined;
      this.access = null;
      this.pinTries = { wrong: 0, until: 0 };
      await this.state.storage.deleteAlarm(); // deleteAll leaves it
      await this.state.storage.deleteAll();
      await this.env.KV.delete(`room:${keyword}`);
    });
  }

  private async deleteFiles(keyword: string): Promise<void> {
    // R2 charges for looking, and most rooms that burn never had a file.
    if (this.hasFiles === false) return;
    let more = true;
    while (more) {
      const { objects, truncated } = await this.env.BUCKET.list({ prefix: `${keyword}/` });
      if (objects.length) await this.env.BUCKET.delete(objects.map((object) => object.key));
      more = truncated;
    }
    await uploadBudget(this.env).forget(keyword);
  }

  private mayEnter(key: string | null): boolean {
    return !this.access || key === this.access.key;
  }

  private handleRoomInfo(key: string | null): Response {
    const exists = this.metadata !== null;
    const mayEnter = this.mayEnter(key);
    return new Response(JSON.stringify({
      exists,
      keyword: this.metadata?.keyword || '',
      createdAt: this.metadata?.createdAt,
      messageCount: mayEnter ? this.messages.length : undefined,
      isLocked: this.isLocked,
      mayEnter,
    }), {
      headers: { 'Content-Type': 'application/json' },
    });
  }

  private async handlePin(request: Request): Promise<Response> {
    const { pin } = await request.json() as { pin?: unknown };
    const reply = (status: number, body: object) =>
      new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

    if (!this.access) return reply(400, { error: 'This room has no PIN. Refresh the page.' });
    if (Date.now() > this.pinTries.until) this.pinTries = { wrong: 0, until: Date.now() + HOUR_MS };
    if (this.pinTries.wrong >= MAX_WRONG_PINS_PER_HOUR) {
      return reply(429, { error: 'Too many wrong PINs. Try again in an hour.' });
    }

    if (hashPin(this.access.key, pin) === this.access.pinHash) return reply(200, { key: this.access.key });
    this.pinTries.wrong++;
    await this.state.storage.put('pinTries', this.pinTries);
    return reply(403, { error: 'Wrong PIN' });
  }

  private async handleCreate(request: Request): Promise<Response> {
    // Read this before looking at the metadata, or two people creating the same
    // room at the same moment would both get it.
    const body = await request.json() as { keyword: string; burnAfterHours?: number; pin?: unknown };
    const { burnAfterHours, pin } = body;

    if (this.metadata) {
      return new Response(JSON.stringify({ error: 'Room already exists' }), {
        status: 409,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // Refused and not ignored: the room must not be less private than they think.
    const problem = burnAfterHours !== undefined && !BURN_AFTER_HOURS.includes(burnAfterHours)
      ? 'A room can burn after 1, 24 or 168 hours'
      : pin !== undefined && (typeof pin !== 'string' || pin.length < 6 || pin.length > 32)
        ? 'A PIN needs 6 to 32 characters'
        : null;
    if (problem) {
      return new Response(JSON.stringify({ error: problem }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const now = Date.now();
    const key = crypto.randomUUID();
    const access = pin ? { key, pinHash: hashPin(key, pin) } : null;

    const metadata: RoomMetadata = {
      keyword: body.keyword,
      createdAt: now,
      lastActiveAt: 0,
      burnsAt: burnAfterHours && now + burnAfterHours * HOUR_MS,
      settings: {
        maxMessages: 1000,
        maxFileSizeMB: 20,
      },
    };

    // Add system message
    const systemMessage: Message = {
      id: crypto.randomUUID(),
      type: 'system',
      content: `Room "${body.keyword}" created`,
      sender: { nickname: 'System', color: '#888888' },
      timestamp: now,
    };

    if (metadata.burnsAt) await this.state.storage.setAlarm(metadata.burnsAt);
    await this.state.storage.put({
      metadata, messages: [systemMessage], isLocked: false, hasFiles: false, ...(access && { access }),
    });
    this.metadata = metadata;
    this.messages = [systemMessage];
    this.isLocked = false;
    this.hasFiles = false;
    this.access = access;
    this.touch();

    return new Response(JSON.stringify({ success: true, metadata: this.metadata, key: access?.key }), {
      headers: { 'Content-Type': 'application/json' },
    });
  }

  private handleWebSocket(request: Request, url: URL): Response {
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    // A browser can't see why a connection was refused, so accept and explain.
    const refusal = !this.metadata ? 'This room does not exist or was deleted.'
      : !this.mayEnter(url.searchParams.get('key')) ? 'This room is private. Open it again and enter its PIN.'
      : this.people().length >= MAX_CONNECTIONS ? 'This room is full right now. Try again later.'
      : null;
    if (refusal) {
      this.state.acceptWebSocket(server);
      this.sendToClient(server, { type: 'error', payload: { message: refusal } });
      server.close(1008, 'Refused');
      return new Response(null, { status: 101, webSocket: client });
    }

    // Get metadata. Nickname and color come straight from the URL; clients put
    // the color into style attributes, so only a plain hex color is accepted.
    const typed = (url.searchParams.get('nickname') || '').trim().slice(0, 32);
    const nickname = !typed || /^system$/i.test(typed) ? 'Anonymous' : typed;
    const requestedColor = url.searchParams.get('color') || '';
    const color = /^#[0-9a-fA-F]{6}$/.test(requestedColor) ? requestedColor : this.generateColor();
    const ip = (request.headers.get('X-Client-IP') || 'unknown').slice(0, 64);
    const ua = (request.headers.get('User-Agent') || 'unknown').slice(0, 256);
    // Keep only the location fields the admin dashboard shows. The whole
    // request.cf object can push the socket attachment past its 2 KB limit,
    // which makes the WebSocket upgrade throw and the visitor can't join.
    const cf = pickLocation(request.headers.get('X-Client-CF'));

    // The browser's ID proves which messages are its own, so nobody else may see
    // it. They see this, which is a different one in every room.
    const secret = url.searchParams.get('id') || '';
    const id = createHash('sha256')
      .update((UUID_REGEX.test(secret) ? secret : crypto.randomUUID()) + this.metadata?.keyword)
      .digest('hex').slice(0, 16);

    const meta: ConnectedClient = {
      id,
      nickname,
      color,
      joinedAt: Date.now(),
      ip,
      ua,
      cf
    };

    // Store metadata on the server-side socket. It is gone once they disconnect.
    this.state.acceptWebSocket(server);
    server.serializeAttachment(meta);
    this.touch();

    // Initial signals
    this.sendToClient(server, this.status());
    this.sendToClient(server, {
      type: 'history',
      payload: { messages: this.messages.slice(-300), you: id },
    });

    this.announce(`${nickname} joined the room`);
    this.broadcastUsers();

    return new Response(null, { status: 101, webSocket: client });
  }

  private status(): WSMessage {
    return { type: 'room-status', payload: { isLocked: this.isLocked, burnsAt: this.metadata?.burnsAt } };
  }

  // For whoever is here right now. Storing these would push out real messages.
  private announce(content: string): void {
    this.broadcast({
      type: 'message',
      payload: {
        id: crypto.randomUUID(),
        type: 'system',
        content,
        sender: { nickname: 'System', color: '#888888' },
        timestamp: Date.now(),
      },
    });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const meta = ws.deserializeAttachment() as ConnectedClient;
    if (!meta) return;

    const tooFast = this.isTooFast(ws, meta);
    let data: WSMessage | null = null;
    if (typeof message === 'string' && message.length <= MAX_FRAME_CHARS) {
      try { data = JSON.parse(message) as WSMessage; } catch { }
    }

    if (data?.type === 'ping') {
      this.sendToClient(ws, { type: 'pong' });
      return;
    }

    const payload = (data?.payload ?? {}) as MessagePayload;
    // The sender picks the ID, so it can send a message again without posting it twice.
    const id = typeof payload.id === 'string' && UUID_REGEX.test(payload.id) ? payload.id : crypto.randomUUID();
    const reject = (reason: string) => this.sendToClient(ws, { type: 'error', payload: { message: reason, id } });

    if (tooFast) {
      reject("You're sending messages too fast. Wait a few seconds.");
    } else if (!data) {
      reject("That message is too long or can't be read.");
    } else if (data.type === 'message' || data.type === 'delete') {
      const isDelete = data.type === 'delete';
      // One at a time, so messages stay in order.
      this.queue = this.queue.then(() => isDelete
        ? this.handleDelete(ws, meta, id, reject)
        : this.handleMessage(ws, meta, id, payload, reject)).catch((error) => {
        console.error(`[Room] Message not ${isDelete ? 'deleted' : 'saved'}:`, error);
        reject(`Your message couldn't be ${isDelete ? 'deleted' : 'saved'}. Please try again.`);
      });
      await this.queue;
    }
  }

  // Counts what each connection sends, and closes one that won't stop.
  private isTooFast(ws: WebSocket, meta: ConnectedClient): boolean {
    const { left: before = BURST, sentAt = 0 } = meta;
    const now = Date.now();
    const left = Math.min(BURST, before + (now - sentAt) / REFILL_MS) - 1;
    ws.serializeAttachment({ ...meta, left, sentAt: now });
    if (left < -BURST) ws.close(1008, 'Too many messages');
    return left < 0;
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string, wasClean: boolean): Promise<void> {
    // Answer the close, or the socket stays half open. 1005 and 1006 mean there
    // was no code, and can't be sent.
    try { ws.close(code === 1005 || code === 1006 ? 1000 : code, reason); } catch { }

    const meta = ws.deserializeAttachment() as ConnectedClient;
    if (meta && this.metadata) {
      this.announce(`${meta.nickname} left the room`);
      this.broadcastUsers();
    }
  }

  async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    this.broadcastUsers();
  }

  private async handleMessage(
    ws: WebSocket, meta: ConnectedClient, id: string, payload: MessagePayload, reject: (reason: string) => void,
  ): Promise<void> {
    // Over all of this address's connections, in any room.
    if (!(await this.env.MESSAGE_LIMITER.limit({ key: meta.ip })).success) {
      reject('Too many messages from your network. Wait a minute.');
      return;
    }

    // Deleted while this message was waiting its turn.
    if (!this.metadata) return;

    // Sent again after the connection dropped, but the first one did arrive.
    const delivered = this.messages.find((m) => m.id === id);
    if (delivered) {
      this.sendToClient(ws, { type: 'message', payload: delivered });
      return;
    }

    if (this.isLocked) {
      reject('Room is read-only.');
      return;
    }

    const content = typeof payload.content === 'string' ? payload.content.trim() : '';
    if (!content) return;
    if (content.length > MAX_MESSAGE_CHARS) {
      reject('That message is too long (max 10,000 characters). Send it as a .txt file instead.');
      return;
    }

    // Clients may send text or files; 'system' messages only come from the room.
    const type = payload.type || 'text';
    if (typeof type !== 'string' || (type !== 'text' && !FILE_KINDS.has(type))) {
      reject('Unsupported message type.');
      return;
    }

    const message: Message = {
      id,
      type: type as MessageType,
      content,
      sender: { nickname: meta.nickname, color: meta.color, id: meta.id },
      timestamp: Date.now(),
    };

    // A file message must point at a file that was uploaded to this room.
    if (type !== 'text') {
      if (!isRoomFileUrl(content, this.metadata.keyword)) {
        reject('Invalid file message.');
        return;
      }
      if (typeof payload.name === 'string') message.name = cleanFileName(payload.name);
      if (typeof payload.size === 'number' && Number.isInteger(payload.size)
        && payload.size > 0 && payload.size <= MAX_FILE_BYTES) {
        message.size = payload.size;
      }
    }

    this.touch();
    await this.saveMessages([...this.messages, message]);
    this.broadcast({ type: 'message', payload: message });
  }

  // Deletes someone's own message for everyone, and its file.
  // ponytail: the file's space is only free again after the daily clean-up.
  private async handleDelete(ws: WebSocket, meta: ConnectedClient, id: string, reject: (reason: string) => void): Promise<void> {
    const removed: WSMessage = { type: 'removed', payload: { id } };
    const message = this.messages.find((m) => m.id === id);
    if (!message) {
      this.sendToClient(ws, removed); // it was already gone
      return;
    }
    if (message.sender.id !== meta.id || this.isLocked) {
      reject(this.isLocked ? 'Room is read-only.' : 'You can only delete your own messages.');
      return;
    }

    if (message.type !== 'text') await this.env.BUCKET.delete(message.content.slice('/files/'.length));
    if (!this.metadata) return; // the room was deleted meanwhile
    await this.saveMessages(this.messages.filter((m) => m.id !== id));
    this.broadcast(removed);
  }

  // Drops the oldest messages until the rest fit, and stores them before showing
  // them, so a failed save leaves the room as it was.
  // ponytail: rewrites the whole history for every message. One SQL row per
  // message if rooms ever get busy enough to notice.
  private async saveMessages(messages: Message[]): Promise<void> {
    // Text can take two bytes a character. 500 covers the rest of a message.
    const size = (message: Message) => message.content.length * 2 + 500;
    const maxMessages = this.metadata?.settings.maxMessages ?? 1000;
    let bytes = messages.reduce((sum, message) => sum + size(message), 0);
    let first = 0;
    while (bytes > MAX_HISTORY_BYTES || messages.length - first > maxMessages) {
      bytes -= size(messages[first++]);
    }

    messages = messages.slice(first);
    await this.state.storage.put('messages', messages);
    this.messages = messages;
  }

  // Keeps the admin's list of rooms current. KV allows 1,000 writes a day on the
  // free plan, so a room writes at most once every 10 minutes, and the chat goes
  // on if that fails.
  private touch(): void {
    if (!this.metadata || Date.now() - this.metadata.lastActiveAt < LIST_UPDATE_MS) return;
    this.metadata.lastActiveAt = Date.now();

    const { keyword, createdAt, lastActiveAt } = this.metadata;
    const entry = { keyword, createdAt, lastActiveAt };
    this.listing = Promise.all([
      this.state.storage.put('metadata', this.metadata),
      this.env.KV.put(`room:${keyword}`, JSON.stringify(entry), { metadata: entry }),
    ]).then(() => { }, (error) => console.error('[Room] Room list not updated:', error));
    this.state.waitUntil(this.listing);
  }

  private broadcast(message: WSMessage): void {
    const data = JSON.stringify(message);
    this.state.getWebSockets().forEach(ws => {
      try { ws.send(data); } catch (e) { }
    });
  }

  // Everyone connected. Someone who is just leaving still has a socket here.
  private people(): ConnectedClient[] {
    return this.state.getWebSockets()
      .filter(ws => ws.readyState === WebSocket.OPEN)
      .map(ws => ws.deserializeAttachment() as ConnectedClient)
      .filter(Boolean);
  }

  private broadcastUsers(): void {
    const users = this.people().map(({ nickname, color, id }) => ({ nickname, color, id }));

    this.broadcast({
      type: 'users',
      payload: { users, count: users.length },
    });
  }

  private sendToClient(ws: WebSocket, message: WSMessage): void {
    try { ws.send(JSON.stringify(message)); } catch (e) { }
  }

  private generateColor(): string {
    const colors = ['#E91E63', '#9C27B0', '#673AB7', '#3F51B5', '#2196F3', '#00BCD4', '#009688', '#4CAF50', '#FF9800', '#FF5722', '#795548', '#607D8B'];
    return colors[Math.floor(Math.random() * colors.length)];
  }
}
