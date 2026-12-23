import { GetCommand } from "@aws-sdk/lib-dynamodb";
import {
  subscriptionRegistryItemSchema,
  type SubscriptionRegistryItem,
} from "@petroglyph/contracts";
import type { ZodError } from "zod";
import { docClient } from "./db.js";
import { graphSubscriptionsTableName } from "./tables.js";
import { ONEDRIVE_PROVIDER } from "./token-vault.js";

export type SubscriptionState = SubscriptionRegistryItem["subscriptionState"];

/**
 * What reading one profile's registry row established: a valid state, no row,
 * a row the contract rejects, or a read that failed. The four stay distinct so
 * the caller can tell "not failed" from "we cannot say".
 */
export type SubscriptionReadResult =
  | { kind: "state"; state: SubscriptionState }
  | { kind: "missing" }
  | { kind: "invalid" }
  | { kind: "error" };

function describeSchemaIssues(error: ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.code}`)
    .join(", ");
}

/**
 * Reads one profile's full registry row and validates it against
 * `subscriptionRegistryItemSchema` in `@petroglyph/contracts`. A row that does
 * not match the contract is invalid, not missing: the full schema is the
 * writer's shape, so accepting a partial row would let a corrupt record steer
 * `/status`.
 *
 * One `GetItem` per live profile. A connection holds a handful of profiles, so
 * a `Scan` of the whole registry would read more for no gain.
 */
export async function readSubscription(profileId: string): Promise<SubscriptionReadResult> {
  try {
    const result = await docClient().send(
      new GetCommand({
        TableName: graphSubscriptionsTableName(),
        Key: { profileId, provider: ONEDRIVE_PROVIDER },
      }),
    );
    if (result.Item === undefined) {
      return { kind: "missing" };
    }

    const parsed = subscriptionRegistryItemSchema.safeParse(result.Item);
    if (!parsed.success) {
      console.warn("[subscriptions] Invalid subscription registry row", {
        table: graphSubscriptionsTableName(),
        profileId,
        provider: ONEDRIVE_PROVIDER,
        reason: describeSchemaIssues(parsed.error),
      });
      return { kind: "invalid" };
    }
    return { kind: "state", state: parsed.data.subscriptionState };
  } catch (error) {
    console.error(
      "[subscriptions] Failed to read subscription registry row",
      {
        table: graphSubscriptionsTableName(),
        profileId,
        provider: ONEDRIVE_PROVIDER,
      },
      error,
    );
    return { kind: "error" };
  }
}
