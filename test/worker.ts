// The real Worker, plus a way for the test to claim upload space directly, so it
// can fill gigabytes without sending any.
import app, { Room, UploadBudget } from '../src/index';
import { uploadBudget } from '../src/budget';
import type { Env } from '../src/types';

export { Room, UploadBudget };

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (new URL(request.url).pathname === '/reserve') {
      const { room, address, size } = await request.json<{ room: string; address: string; size: number }>();
      return Response.json(await uploadBudget(env).reserve(room, address, size));
    }
    return app.fetch(request, env, ctx);
  },
};
