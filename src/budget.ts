import { createHash } from 'node:crypto';
import { DurableObject } from 'cloudflare:workers';
import type { Env } from './types';

const MB = 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;

// R2 is free up to 10 GB and bills the owner's card past that, so an upload is
// refused unless it fits all these limits. Every bucket on the account shares
// the 10 GB, so the total stays well below it.
const MAX_TOTAL_BYTES = 4 * 1024 * MB;
const MAX_ROOM_BYTES = 1024 * MB;
const MAX_DAILY_BYTES = 500 * MB; // per address
// Rooms that burn give their space back early, so it could be filled over and
// over. This keeps R2's writes and look-ups under the free million a month.
const MAX_DAILY_TOTAL_BYTES = 4 * 1024 * MB;
const FILE_LIFETIME_MS = 7 * DAY_MS;
// Files from before the clean-up existed are kept. app/lib/files.ts has this date too.
const KEPT_BEFORE = Date.UTC(2026, 11, 26);

// R2 meters writes too. Counting a tiny file as 256 KB makes the byte limits
// cap the number of files as well.
const charge = (size: number) => Math.max(size, MB / 4);

export const uploadBudget = (env: Env) => env.UPLOADS.get(env.UPLOADS.idFromName('all'));

// Keeps count of what is stored in R2. The whole app shares one of these.
export class UploadBudget extends DurableObject<Env> {
  private sweeping?: Promise<void>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS used (id TEXT PRIMARY KEY, bytes INTEGER NOT NULL)');
  }

  // Claims space for one upload. Returns why it can't be stored, or null.
  async reserve(room: string, address: string, size: number, dryRun = false): Promise<string | null> {
    // No alarm means nothing was counted yet, or the last sweep failed. The local
    // simulator also loses alarms when it restarts, and then one is overdue.
    const next = await this.ctx.storage.getAlarm();
    if (this.sweeping || next === null || next < Date.now()) await this.sweep();

    const limits: [id: string, max: number, reason: string][] = [
      ['total', MAX_TOTAL_BYTES, 'FekoYaha is full right now. Files are cleared after 7 days, so try again later.'],
      ['today', MAX_DAILY_TOTAL_BYTES, 'FekoYaha has taken all the files it can for today. Try again tomorrow.'],
      [`room:${room}`, MAX_ROOM_BYTES, 'This room is full (1 GB). Files are cleared after 7 days.'],
      [await this.addressId(address), MAX_DAILY_BYTES, 'Your network has used up its 500 MB of uploads for today. Try again tomorrow.'],
    ];
    for (const [id, max, reason] of limits) {
      if (this.used(id) + charge(size) > max) return reason;
    }
    if (!dryRun) for (const [id] of limits) this.add(id, charge(size));
    return null;
  }

  // The upload failed, so give its space back. The attempt still counts a little
  // towards the day's limits, because R2 may bill for it.
  async release(room: string, address: string, size: number): Promise<void> {
    for (const id of ['today', await this.addressId(address)]) this.add(id, charge(0) - charge(size));
    for (const id of ['total', `room:${room}`]) this.add(id, -charge(size));
  }

  // All of a room's files were deleted.
  async forget(room: string): Promise<void> {
    this.add('total', -this.used(`room:${room}`));
    this.ctx.storage.sql.exec('DELETE FROM used WHERE id = ?', `room:${room}`);
  }

  // Once a day.
  alarm(): Promise<void> {
    return this.sweep();
  }

  // Deletes expired files, then recounts from what is really in the bucket so
  // the numbers can't drift. This also starts everyone's day over.
  private sweep(): Promise<void> {
    return (this.sweeping ??= this.recount().finally(() => { this.sweeping = undefined; }));
  }

  // ponytail: a file still uploading during the recount is missed until the next
  // one. The space between MAX_TOTAL_BYTES and the free limit absorbs that.
  private async recount(): Promise<void> {
    const kept = new Map([['total', 0]]);
    let cursor: string | undefined;
    do {
      const page = await this.env.BUCKET.list({ cursor });
      const expired: string[] = [];
      for (const { key, size, uploaded } of page.objects) {
        const at = uploaded.getTime();
        if (at >= KEPT_BEFORE && Date.now() - at > FILE_LIFETIME_MS) {
          expired.push(key);
          continue;
        }
        for (const id of ['total', `room:${key.split('/')[0]}`]) kept.set(id, (kept.get(id) ?? 0) + charge(size));
      }
      if (expired.length) await this.env.BUCKET.delete(expired);
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);

    await this.ctx.storage.delete('salt');
    this.ctx.storage.sql.exec('DELETE FROM used');
    for (const [id, bytes] of kept) this.add(id, bytes);
    await this.ctx.storage.setAlarm(Date.now() + DAY_MS);
  }

  private used(id: string): number {
    return this.ctx.storage.sql.exec<{ bytes: number }>('SELECT bytes FROM used WHERE id = ?', id).toArray()[0]?.bytes ?? 0;
  }

  private add(id: string, bytes: number): void {
    this.ctx.storage.sql.exec(
      'INSERT INTO used VALUES (?1, MAX(0, ?2)) ON CONFLICT (id) DO UPDATE SET bytes = MAX(0, bytes + ?2)', id, bytes);
  }

  // Addresses are only kept scrambled, and only until the next sweep.
  private async addressId(address: string): Promise<string> {
    let salt = await this.ctx.storage.get<string>('salt');
    if (!salt) {
      salt = crypto.randomUUID();
      await this.ctx.storage.put('salt', salt);
    }
    return 'from:' + createHash('sha256').update(salt + address).digest('hex');
  }
}
