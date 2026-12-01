import { CreateReceiptRequest, Uuid } from '@fairshare/contracts';
import { Hono, type Context } from 'hono';
import type { AuthedEnv } from '../../http/context';
import { AppError } from '../../http/errors';
import { validate } from '../../http/validate';
import type { GroupEnv } from '../groups/membership';
import { ReceiptsRateLimited, type ReceiptsService } from './service';

/** Under /groups/:groupId, behind requireMembership: start uploading a bill for this group. */
export function groupReceiptsRoutes(receipts: ReceiptsService) {
  return new Hono<GroupEnv>().post(
    '/receipts',
    validate('json', CreateReceiptRequest),
    async (c) => {
      try {
        const { response, created } = await receipts.create(
          c.var.user.id,
          c.var.membership,
          c.req.valid('json'),
        );
        return c.json(response, created ? 201 : 200);
      } catch (error) {
        if (error instanceof ReceiptsRateLimited) {
          c.header('Retry-After', String(error.retryAfterSeconds));
        }
        throw error;
      }
    },
  );
}

/** A bill's ID from the path; anything that isn't a UUID can't exist, so it's 404. */
const receiptId = (c: Context) => {
  const id = Uuid.safeParse(c.req.param('id'));
  if (!id.success)
    throw new AppError('NOT_FOUND', 'This bill doesn’t exist, or isn’t yours to see.');
  return id.data;
};

/** RFC 6266: an ASCII fallback, and the real name encoded. */
function contentDisposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  return `inline; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/** What the server can do, and a bill's own routes. */
export function receiptsRoutes(receipts: ReceiptsService) {
  return new Hono<AuthedEnv>()
    .get('/features', (c) => c.json(receipts.features()))
    .get('/receipts/:id/file', async (c) => {
      const { bytes, contentType, fileName } = await receipts.file(c.var.user.id, receiptId(c));
      return c.body(bytes, 200, {
        'Content-Type': contentType,
        'Content-Disposition': contentDisposition(
          fileName ?? (contentType === 'application/pdf' ? 'bill.pdf' : 'bill.jpg'),
        ),
        // Only this person's browser, briefly: access is checked on every request.
        'Cache-Control': 'private, max-age=300',
      });
    })
    .delete('/receipts/:id', async (c) => {
      await receipts.discard(c.var.user.id, receiptId(c));
      return c.body(null, 204);
    });
}
