import User from "../models/user.models.js";

/**
 * Brings the users collection's indexes in line with the schema.
 *
 * The phone index used to be a plain unique index, which treats a missing
 * phone as `null` and so allows only one account without a phone. Accounts
 * created through Google/Apple have no phone until the user adds one, so the
 * index is now partial (only string phones must be unique). MongoDB can't
 * change an index's options in place: drop the old one and let
 * `createIndexes` build the new one.
 *
 * Safe to run on every start: it does nothing once the index is partial.
 */
export async function migrateUserIndexes() {
  try {
    const collection = User.collection;
    const indexes = await collection.indexes().catch((err) => {
      // Fresh database: the collection doesn't exist yet.
      if (err?.codeName === "NamespaceNotFound") return [];
      throw err;
    });

    const phoneIndex = indexes.find(
      (idx) => idx.key && Object.keys(idx.key).length === 1 && idx.key.phone === 1,
    );
    if (phoneIndex && !phoneIndex.partialFilterExpression) {
      console.log(` Migrating users.${phoneIndex.name} to a partial unique index`);
      await collection.dropIndex(phoneIndex.name);
    }

    // An empty-string phone counts as a phone in the partial index; an
    // explicit null is just noise. Normalise both to "absent".
    await collection.updateMany(
      { $or: [{ phone: { $type: "null" } }, { phone: "" }] },
      { $unset: { phone: "" } },
    );

    await User.createIndexes();
  } catch (error) {
    // Never block startup on this; the old index only limits phone-less
    // (Google/Apple) accounts to one until the migration succeeds.
    console.error(" User index migration failed:", error?.message || error);
  }
}
