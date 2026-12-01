// The ai_requests log: every provider call, for the per-person limits and the daily token and spend
// caps. Never touches transactions (Blueprint 8.1, enforced by architecture.test.ts).

import { aiRequests, type Db } from '@fairshare/db';
import { and, eq, gte, sql } from 'drizzle-orm';

export type NewAiRequest = typeof aiRequests.$inferInsert;

/** Records one provider call; returns its ID. */
export async function insertRequest(db: Db, row: NewAiRequest): Promise<number> {
  const [inserted] = await db.insert(aiRequests).values(row).returning({ id: aiRequests.id });
  return inserted!.id;
}

/** Provider calls made for this person since `since`. */
export async function callsSince(db: Db, userId: string, since: Date): Promise<number> {
  const [row] = await db
    .select({ count: sql<string>`count(*)` })
    .from(aiRequests)
    .where(and(eq(aiRequests.userId, userId), gte(aiRequests.createdAt, since)));
  return Number(row!.count);
}

/** Tokens and cost spent since `since`, per provider. */
export async function usageSince(
  db: Db,
  since: Date,
): Promise<Map<string, { tokens: number; costMicros: number }>> {
  const rows = await db
    .select({
      provider: aiRequests.provider,
      tokens: sql<string>`coalesce(sum(coalesce(${aiRequests.inputTokens}, 0) + coalesce(${aiRequests.outputTokens}, 0)), 0)`,
      costMicros: sql<string>`coalesce(sum(${aiRequests.costMicros}), 0)`,
    })
    .from(aiRequests)
    .where(gte(aiRequests.createdAt, since))
    .groupBy(aiRequests.provider);
  return new Map(
    rows.map((r) => [
      r.provider ?? '',
      { tokens: Number(r.tokens), costMicros: Number(r.costMicros) },
    ]),
  );
}
