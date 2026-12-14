import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { docClient } from "./db.js";
import { graphSubscriptionsTableName } from "./tables.js";
import { ONEDRIVE_PROVIDER } from "./token-vault.js";

/**
 * The states one profile's subscription can hold in the registry.
 * `@petroglyph/contracts` carries the same vocabulary only inside
 * `subscriptionRegistryItemSchema`, with no standalone state schema to import,
 * so this reader restates the three values it acts on.
 */
export const subscriptionStateSchema = z.enum(["pending", "active", "failed"]);
export type SubscriptionState = z.infer<typeof subscriptionStateSchema>;

/**
 * Only the attribute a status reader needs. The full registry item contract is
 * `subscriptionRegistryItemSchema` in `@petroglyph/contracts`
 * (`packages/contracts/src/subscription-registry.ts`); parsing the whole item
 * here would reject a row for a field this reader never uses.
 */
const registryStateSchema = z.object({ subscriptionState: subscriptionStateSchema });

/**
 * Reads one profile's subscription state, or `null` when the registry holds no
 * row for it. A row that does not parse answers `null` too: an unreadable row
 * proves nothing about the connection, so it must not raise
 * `reconnect_required` on its own.
 *
 * One `GetItem` per live profile. A connection holds a handful of profiles, so
 * a `Scan` of the whole registry would read more for no gain.
 */
export async function readSubscriptionState(profileId: string): Promise<SubscriptionState | null> {
  const result = await docClient().send(
    new GetCommand({
      TableName: graphSubscriptionsTableName(),
      Key: { profileId, provider: ONEDRIVE_PROVIDER },
    }),
  );
  const parsed = registryStateSchema.safeParse(result.Item);
  return parsed.success ? parsed.data.subscriptionState : null;
}
