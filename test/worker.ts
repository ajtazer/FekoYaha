// The real Worker, plus ways for the test to claim upload space directly, so it
// can fill gigabytes without sending any, and to skip waiting for time to pass.
import app, { Room as RealRoom, UploadBudget as RealBudget } from '../src/index';
import { uploadBudget } from '../src/budget';
import type { Env } from '../src/types';

export class UploadBudget extends RealBudget {
  nextDay(): void {
    this.ctx.storage.sql.exec("DELETE FROM used WHERE id = 'today' OR id LIKE 'from:%'");
  }

  // Cleans up as if it were `now` and every file had arrived at `uploaded`.
  async cleanUp(uploaded: number, now: number): Promise<void> {
    const { env } = this;
    const clock = Date.now;
    const list = async (options: R2ListOptions) => {
      const page = await env.BUCKET.list(options);
      return { ...page, objects: page.objects.map(({ key, size }) => ({ key, size, uploaded: new Date(uploaded) })) };
    };
    this.env = { ...env, BUCKET: { list, delete: (keys: string[]) => env.BUCKET.delete(keys) } } as any;
    Date.now = () => now;
    try {
      await this.alarm();
    } finally {
      Date.now = clock;
      this.env = env;
    }
  }
}

export class Room extends RealRoom {
  async fetch(request: Request): Promise<Response> {
    if (!request.url.endsWith('/almost-burned')) return super.fetch(request);
    const { state, metadata } = this as any;
    metadata.burnsAt = Date.now() + 500;
    await state.storage.put('metadata', metadata);
    await state.storage.setAlarm(metadata.burnsAt);
    return new Response();
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === '/next-day') {
      await (uploadBudget(env) as unknown as { nextDay(): Promise<void> }).nextDay();
      return new Response();
    }
    if (pathname === '/clean-up') {
      const { uploaded, now } = await request.json<{ uploaded: number; now: number }>();
      await (uploadBudget(env) as unknown as { cleanUp(uploaded: number, now: number): Promise<void> }).cleanUp(uploaded, now);
      return new Response();
    }
    if (pathname.endsWith('/almost-burned')) {
      return env.ROOMS.get(env.ROOMS.idFromName(pathname.split('/')[1])).fetch(request);
    }
    if (pathname === '/reserve') {
      const { room, address, size } = await request.json<{ room: string; address: string; size: number }>();
      return Response.json(await uploadBudget(env).reserve(room, address, size));
    }
    return app.fetch(request, env, ctx);
  },
};
