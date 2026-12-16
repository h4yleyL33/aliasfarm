import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { Env } from './env.js';
import { AppError, errorEnvelope, ERROR_STATUS } from './lib/errors.js';
import { bodyGuard } from './lib/guard.js';
import { api, v1 } from './http/router.js';
import type { AppEnv } from './http/admin.js';
import { handleInboundEmail } from './modules/mail.js';

const app = new Hono<AppEnv>();

app.use('/api/*', bodyGuard);
app.use('/v1/*', bodyGuard);

app.route('/api', api);
app.route('/v1', v1);

app.notFound(() => {
  throw new AppError('NOT_FOUND');
});

app.onError((error, c) => {
  if (error instanceof AppError) {
    return c.json(errorEnvelope(error), error.status as ContentfulStatusCode);
  }
  // Detail internal hanya ke log, tidak pernah ke respons.
  console.error('unhandled_error', error);
  const fallback = new AppError('INTERNAL');
  return c.json(errorEnvelope(fallback), ERROR_STATUS.INTERNAL as ContentfulStatusCode);
});

/** Email handler (M4): disposisi per penerima, simpan OTP, teruskan sisanya. */
async function email(message: ForwardableEmailMessage, env: Env): Promise<void> {
  try {
    await handleInboundEmail(env, message);
  } catch (error) {
    console.error('email_handler_error', error);
    message.setReject('aliasfarm: email handler gagal');
  }
}

/**
 * Cron: slot sudah dideklarasikan di wrangler.jsonc, isi menyusul
 * (probe 15m, rollup+backup 1h, purge 3h, MX 6h).
 */
async function scheduled(controller: ScheduledController): Promise<void> {
  console.log('cron', controller.cron);
}

export default {
  fetch: app.fetch,
  email,
  scheduled,
} satisfies ExportedHandler<Env>;