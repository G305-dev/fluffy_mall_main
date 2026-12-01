/*
 * In-memory stand-in for the small slice of the MongoDB driver these modules
 * use, so the reservation and stock logic can be exercised without a live
 * replica set.
 *
 * What it does model faithfully:
 *   - a single-document update is atomic (no interleaving inside one call)
 *   - conditional filters ($gte, $ne, $elemMatch, $in, $or, $exists, $gt, $lt)
 *   - $inc / $set / $push + $slice / $pull / $unset
 *   - unique _id insert collisions
 *
 * What it does not model: real replica-set transactions, write concerns, or
 * network failures. Those remain unverified and are called out in the report.
 */

/**
 * Deep copy that preserves Date instances (JSON.stringify would turn them
 * into strings and hide real bugs around timestamp handling).
 */
function clone(value) {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Date) return new Date(value.getTime());
  if (Array.isArray(value)) return value.map(clone);
  const out = {};
  for (const [key, entry] of Object.entries(value)) out[key] = clone(entry);
  return out;
}

function getPath(doc, path) {
  const parts = path.split(".");
  let cursor = doc;
  for (const part of parts) {
    if (cursor === null || cursor === undefined) return undefined;
    /*
     * A missing field is reported as undefined, exactly as MongoDB does, so
     * `{ field: { $exists: false } }` matches a document that never had it.
     * Without this, array filters on an absent nested path never matched.
     */
    /*
     * Numeric segments address an array element, exactly as MongoDB's dotted
     * path resolution does. Without this, a query like
     * `{ "manualReview.0": { $exists: true } }` matched nothing even on a
     * document with a populated array, so a whole class of "is this list
     * non-empty" filters silently returned no rows.
     */
    if (Array.isArray(cursor) && /^\d+$/.test(part)) {
      const index = Number(part);
      if (index >= cursor.length) return undefined;
      cursor = cursor[index];
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(cursor, part)) return undefined;
    cursor = cursor[part];
  }
  return cursor;
}

function setPath(doc, path, value) {
  const parts = path.split(".");
  let cursor = doc;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const part = parts[i];
    if (cursor[part] === null || typeof cursor[part] !== "object") cursor[part] = {};
    cursor = cursor[part];
  }
  cursor[parts[parts.length - 1]] = value;
}

function unsetPath(doc, path) {
  const parts = path.split(".");
  let cursor = doc;
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (cursor === null || typeof cursor !== "object") return;
    cursor = cursor[parts[i]];
  }
  if (cursor && typeof cursor === "object") delete cursor[parts[parts.length - 1]];
}

function isDate(value) {
  return value instanceof Date;
}

function compare(a, b) {
  if (isDate(a) || isDate(b)) {
    return (isDate(a) ? a.getTime() : a) - (isDate(b) ? b.getTime() : b);
  }
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function matchesCondition(value, condition) {
  if (condition === null) return value === null || value === undefined;

  if (condition instanceof RegExp) {
    return typeof value === "string" && condition.test(value);
  }

  if (isDate(condition)) {
    return isDate(value) ? value.getTime() === condition.getTime() : value === condition;
  }

  if (Array.isArray(condition)) {
    // $in style shorthand is not used here, but array equality is.
    return Array.isArray(value) && JSON.stringify(value) === JSON.stringify(condition);
  }

  if (typeof condition === "object") {
    const operators = Object.keys(condition);
    const isOperator = operators.every((key) => key.startsWith("$"));
    if (isOperator) {
      return operators.every((operator) => {
        const operand = condition[operator];
        switch (operator) {
          case "$eq":
            return matchesCondition(value, operand);
          case "$ne":
            if (Array.isArray(value)) return !value.some((entry) => matchesCondition(entry, operand));
            return !matchesCondition(value, operand);
          case "$gte":
            return value !== undefined && value !== null && compare(value, operand) >= 0;
          case "$gt":
            return value !== undefined && value !== null && compare(value, operand) > 0;
          case "$lte":
            return value !== undefined && value !== null && compare(value, operand) <= 0;
          case "$lt":
            return value !== undefined && value !== null && compare(value, operand) < 0;
          case "$in":
            return operand.some((option) => matchesCondition(value, option));
          case "$nin":
            return !operand.some((option) => matchesCondition(value, option));
          case "$exists":
            return operand ? value !== undefined : value === undefined;
          case "$size":
            return Array.isArray(value) && value.length === operand;
          case "$elemMatch":
            return Array.isArray(value) && value.some((entry) => matchesFilter(entry, operand));
          case "$not":
            return !matchesCondition(value, operand);
          default:
            throw new Error(`Unsupported query operator ${operator}`);
        }
      });
    }

    // Nested object equality / nested conditional object.
    if (value === null || typeof value !== "object") return false;
    return matchesFilter(value, condition);
  }

  return value === condition;
}

function matchesFilter(doc, filter) {
  for (const [key, condition] of Object.entries(filter || {})) {
    if (key === "$or") {
      if (!condition.some((entry) => matchesFilter(doc, entry))) return false;
      continue;
    }
    if (key === "$and") {
      if (!condition.every((entry) => matchesFilter(doc, entry))) return false;
      continue;
    }

    /*
     * A numeric segment pins one element. MongoDB resolves `a.0` to the first
     * element of `a`, not to "any element of a", so it must not take the
     * any-element branch below — that branch would look for a field literally
     * named "0" inside each element and match nothing.
     */
    if (key.includes(".")) {
      const [head, ...rest] = key.split(".");
      const headValue = doc[head];
      if (Array.isArray(headValue) && !/^\d+$/.test(rest[0] ?? "")) {
        const subKey = rest.join(".");
        const anyMatch = headValue.some((entry) =>
          matchesCondition(getPath(entry, subKey), condition)
        );
        if (!anyMatch) return false;
        continue;
      }
      if (!matchesCondition(getPath(doc, key), condition)) return false;
      continue;
    }

    if (!matchesCondition(doc[key], condition)) return false;
  }
  return true;
}


/**
 * Resolve a plain positional path such as "variants.$.stock".
 * MongoDB binds "$" to the first array element that satisfied the query,
 * which for these queries is always the elemMatch target.
 */
function positionalTarget(doc, path, filter) {
  const match = /^(\w+)\.\$\.(.+)$/.exec(path);
  if (!match) return null;
  const [, arrayField, subPath] = match;
  const list = doc[arrayField];
  if (!Array.isArray(list) || !list.length) return null;

  // Find the index the query selected via $elemMatch, if present.
  const condition = filter?.[arrayField];
  if (condition && typeof condition === "object" && condition.$elemMatch) {
    const index = list.findIndex((entry) => matchesFilter(entry, condition.$elemMatch));
    if (index >= 0) return { list, index, subPath };
  }
  return { list, index: 0, subPath };
}

function applyUpdate(doc, update, arrayFilters, filter, isInsert = false) {
  let changed = false;

  const resolveArrayPath = (path, value, operation) => {
    // Handle "variants.$[v].field"
    const match = /^(\w+)\.\$\[(\w+)\]\.(.+)$/.exec(path);
    if (!match) return false;
    const [, arrayField, identifier, subPath] = match;
    const filter = (arrayFilters || []).find(
      (entry) => Object.keys(entry).some((key) => key.startsWith(`${identifier}.`))
    );
    const list = doc[arrayField];
    if (!Array.isArray(list) || !filter) return false;

    let touched = false;
    for (const entry of list) {
      const ok = Object.entries(filter).every(([filterKey, filterValue]) => {
        const subKey = filterKey.split(".")[1];
        const actual = entry[subKey];
        /*
         * `{ field: { $exists: false } }` must be true when the entry simply
         * has no such field — the common case for a standard product, whose
         * line state carries no variantId at all.
         */
        if (
          filterValue &&
          typeof filterValue === "object" &&
          "$exists" in filterValue
        ) {
          const has = Object.prototype.hasOwnProperty.call(entry, subKey) && actual !== undefined;
          return filterValue.$exists ? has : !has;
        }
        return actual === filterValue;
      });
      if (!ok) continue;
      if (operation === "inc") {
        entry[subPath] = (Number(entry[subPath]) || 0) + value;
        touched = true;
      } else if (operation === "set") {
        entry[subPath] = value;
        touched = true;
      } else if (operation === "pull") {
        if (Array.isArray(entry[subPath])) {
          const before = entry[subPath].length;
          entry[subPath] = entry[subPath].filter((item) => item !== value);
          if (entry[subPath].length !== before) touched = true;
        }
      } else if (operation === "push") {
        if (!Array.isArray(entry[subPath])) entry[subPath] = [];
        const values = value.$each || [value];
        entry[subPath].push(...values);
        if (typeof value.$slice === "number" && value.$slice < 0) {
          entry[subPath] = entry[subPath].slice(value.$slice);
        }
        touched = true;
      }
    }
    return touched;
  };

  /*
   * `$setOnInsert` only applies to an upsert that actually inserted. The
   * caller passes `isInsert` through; a plain update ignores these fields.
   */
  if (update.$setOnInsert && isInsert) {
    for (const [path, value] of Object.entries(update.$setOnInsert)) {
      setPath(doc, path, clone(value));
      changed = true;
    }
  }

  if (update.$set) {
    for (const [path, value] of Object.entries(update.$set)) {
      if (resolveArrayPath(path, value, "set")) { changed = true; continue; }
      const target = positionalTarget(doc, path, filter);
      if (target) {
        target.list[target.index][target.subPath] = clone(value);
        changed = true;
        continue;
      }
      const before = getPath(doc, path);
      const next = clone(value);
      if (JSON.stringify(before) !== JSON.stringify(next)) changed = true;
      setPath(doc, path, next);
    }
  }

  if (update.$inc) {
    for (const [path, value] of Object.entries(update.$inc)) {
      if (resolveArrayPath(path, value, "inc")) { changed = true; continue; }
      const target = positionalTarget(doc, path, filter);
      if (target) {
        const current = Number(target.list[target.index][target.subPath]) || 0;
        target.list[target.index][target.subPath] = current + value;
        changed = true;
        continue;
      }
      const before = getPath(doc, path);
      setPath(doc, path, (Number(before) || 0) + value);
      changed = true;
    }
  }

  /*
   * `$addToSet` adds values that are not already present.
   *
   * This operator was missing entirely, which meant every import progress
   * marker (`applied`, `createdIds`) was silently dropped by the fake while
   * the tests still passed — the crash-recovery tests were exercising a
   * database that never recorded progress. Implementing it is what made the
   * create-rollback path fail loudly, and that failure was a real bug.
   */
  if (update.$addToSet) {
    for (const [path, value] of Object.entries(update.$addToSet)) {
      if (resolveArrayPath(path, value, "addToSet")) { changed = true; continue; }
      const existing = getPath(doc, path);
      const list = Array.isArray(existing) ? existing : [];
      const values = value && value.$each ? value.$each : [value];
      let added = false;
      for (const entry of values) {
        const present = list.some((item) => JSON.stringify(item) === JSON.stringify(entry));
        if (!present) {
          list.push(clone(entry));
          added = true;
        }
      }
      if (!Array.isArray(existing)) setPath(doc, path, list);
      if (added) changed = true;
    }
  }

  if (update.$push) {
    for (const [path, value] of Object.entries(update.$push)) {
      if (resolveArrayPath(path, value, "push")) { changed = true; continue; }
      if (!Array.isArray(getPath(doc, path))) setPath(doc, path, []);
      const list = getPath(doc, path);
      const values = value.$each || [value];
      list.push(...values);
      if (typeof value.$slice === "number" && value.$slice < 0) {
        setPath(doc, path, list.slice(value.$slice));
      }
      changed = true;
    }
  }

  if (update.$pull) {
    for (const [path, value] of Object.entries(update.$pull)) {
      if (resolveArrayPath(path, value, "pull")) { changed = true; continue; }
      const list = getPath(doc, path);
      if (Array.isArray(list)) {
        const before = list.length;
        /*
         * `$pull` removes elements that *match* the given condition, not only
         * those strictly equal to it. Removing a sub-document by `{ _id: x }`
         * is the common case — it matches whenever that field is equal, even
         * though the element carries other fields too. Treating the argument
         * as a whole-value comparison made those removals silent no-ops,
         * which hid a real bug behind a passing test.
         */
        setPath(
          doc,
          path,
          list.filter((item) => !matchesPullCondition(item, value))
        );
        if (getPath(doc, path).length !== before) changed = true;
      }
    }
  }

  if (update.$unset) {
    for (const path of Object.keys(update.$unset)) unsetPath(doc, path);
  }

  return changed;
}

class Cursor {
  constructor(docs) {
    this.docs = docs;
  }
  sort(spec) {
    const keys = Object.entries(spec || {});
    this.docs.sort((a, b) => {
      for (const [key, direction] of keys) {
        const result = compare(getPath(a, key), getPath(b, key));
        if (result !== 0) return result * direction;
      }
      return 0;
    });
    return this;
  }
  limit(count) {
    this.docs = this.docs.slice(0, count);
    return this;
  }
  project(spec) {
    if (!spec) return this;
    const keep = Object.entries(spec).filter(([, v]) => v).map(([k]) => k);
    if (!keep.length) return this;
    this.docs = this.docs.map((doc) => {
      const out = {};
      for (const key of keep) if (doc[key] !== undefined) out[key] = clone(doc[key]);
      if (doc._id !== undefined && spec._id !== 0) out._id = doc._id;
      return out;
    });
    return this;
  }
  async toArray() {
    return this.docs.map(clone);
  }
}

class Collection {
  constructor(name) {
    this.name = name;
    this.docs = [];
    this.failNextInsert = null;
    this.failNextUpdate = null;
  }

  async insertOne(doc) {
    if (this.failNextInsert) {
      const error = this.failNextInsert;
      this.failNextInsert = null;
      throw error;
    }
    if (doc._id !== undefined && this.docs.some((entry) => entry._id === doc._id)) {
      const error = new Error("E11000 duplicate key error");
      error.code = 11000;
      throw error;
    }
    this.docs.push(clone(doc));
    return { acknowledged: true, insertedId: doc._id };
  }

  async findOne(filter = {}, options = {}) {
    const match = this.docs.find((doc) => matchesFilter(doc, filter));
    if (!match) return null;
    let out = clone(match);
    if (options.projection) {
      const keep = Object.entries(options.projection).filter(([, v]) => v).map(([k]) => k);
      if (keep.length) {
        const projected = {};
        for (const key of keep) if (out[key] !== undefined) projected[key] = out[key];
        projected._id = out._id;
        out = projected;
      }
    }
    return out;
  }

  find(filter = {}) {
    const matched = this.docs.filter((doc) => matchesFilter(doc, filter)).map(clone);
    return new Cursor(matched);
  }

  async updateOne(filter, update, options = {}) {
    if (this.failNextUpdate) {
      const error = this.failNextUpdate;
      this.failNextUpdate = null;
      throw error;
    }
    const index = this.docs.findIndex((doc) => matchesFilter(doc, filter));
    if (index === -1) {
      if (options.upsert) {
        const base = { ...filter };
        const doc = clone(base);
        applyUpdate(doc, update, options.arrayFilters, filter, true);
        this.docs.push(doc);
        return { acknowledged: true, modifiedCount: 1, upsertedCount: 1, matchedCount: 0 };
      }
      return { acknowledged: true, modifiedCount: 0, matchedCount: 0 };
    }
    const changed = applyUpdate(this.docs[index], update, options.arrayFilters, filter);
    return {
      acknowledged: true,
      modifiedCount: changed ? 1 : 0,
      matchedCount: 1,
    };
  }

  async updateMany(filter, update, options = {}) {
    let count = 0;
    for (const doc of this.docs) {
      if (!matchesFilter(doc, filter)) continue;
      if (applyUpdate(doc, update, options.arrayFilters, filter)) count += 1;
    }
    return { acknowledged: true, modifiedCount: count };
  }

  async deleteMany(filter = {}) {
    const before = this.docs.length;
    this.docs = this.docs.filter((doc) => !matchesFilter(doc, filter));
    return { acknowledged: true, deletedCount: before - this.docs.length };
  }

  async deleteOne(filter = {}) {
    const index = this.docs.findIndex((doc) => matchesFilter(doc, filter));
    if (index === -1) return { deletedCount: 0, acknowledged: true };
    this.docs.splice(index, 1);
    return { deletedCount: 1, acknowledged: true };
  }

  async deleteMany(filter = {}) {
    const before = this.docs.length;
    this.docs = this.docs.filter((doc) => !matchesFilter(doc, filter));
    return { deletedCount: before - this.docs.length, acknowledged: true };
  }

  async countDocuments(filter = {}) {
    return this.docs.filter((doc) => matchesFilter(doc, filter)).length;
  }

  async distinct(field) {
    const values = new Set();
    for (const doc of this.docs) {
      const value = getPath(doc, field);
      if (value !== undefined) values.add(value);
    }
    return Array.from(values);
  }
}

/**
 * Does an array element satisfy a `$pull` condition?
 *
 * Handles the two forms used in this codebase: a bare value (remove exact
 * matches) and a plain object (remove elements whose fields all equal the
 * given values).
 */
function matchesPullCondition(item, condition) {
  if (condition === null || typeof condition !== "object" || Array.isArray(condition)) {
    return item === condition;
  }
  const keys = Object.keys(condition);
  if (!keys.length) return false;
  if (keys.every((key) => item && typeof item === "object" && key in item)) {
    return keys.every((key) => item[key] === condition[key]);
  }
  return item === condition;
}

export class FakeDb {
  constructor(options = {}) {
    this.collections = new Map();
    /*
     * Whether `hello` reports a replica set. Tests set this explicitly so the
     * transactional and resumable checkout paths are each exercised on
     * purpose rather than by accident.
     */
    this.replicaSet = options.replicaSet ?? false;
  }

  collection(name) {
    if (!this.collections.has(name)) this.collections.set(name, new Collection(name));
    return this.collections.get(name);
  }

  async command() {
    // What a real server reports; `setName` is what decides transaction
    // support in lib/inventory/transactions.ts.
    return this.replicaSet ? { ok: 1, setName: "rs0" } : { ok: 1 };
  }

  /** Simulate a crash at the next insert/update on a collection. */
  failNext(collectionName, operation, error = new Error("simulated failure")) {
    const collection = this.collection(collectionName);
    if (operation === "insert") collection.failNextInsert = error;
    else collection.failNextUpdate = error;
  }

  reset() {
    for (const collection of this.collections.values()) {
      collection.docs = [];
      collection.failNextInsert = null;
      collection.failNextUpdate = null;
    }
  }
}

export function makeProduct(overrides = {}) {
  return {
    id: "p-1",
    slug: "kettle",
    name: "Kettle",
    category: "electric-kettle",
    price: 20000,
    stock: 10,
    images: [],
    short: "",
    description: "",
    variants: [],
    ...overrides,
  };
}

export function makeOrder(overrides = {}) {
  return {
    id: "FNY-20260101-AAAA",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    customer: { name: "Ada", phone: "0800", email: "ada@example.com", address: "1 St", state: "Lagos" },
    items: [{ productId: "p-1", name: "Kettle", unitPrice: 20000, qty: 2 }],
    fulfilment: "delivery",
    zone: "lagos",
    subtotal: 40000,
    deliveryFee: 0,
    pickupDiscount: 0,
    total: 40000,
    status: "pending_payment",
    payment: { method: "paystack", status: "pending", amount: 40000, reference: "FNY-20260101-AAAA" },
    ...overrides,
  };
}
