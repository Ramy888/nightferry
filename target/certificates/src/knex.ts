import type { Knex } from "knex";
import type { Tables } from "knex/types/tables.js";

import { DatabaseError, type TDbClient } from "./support.ts";

export type TFindFilter<R extends object = object> = Partial<R> & {
  $in?: Partial<{ [k in keyof R]: R[k][] }>;
  $notNull?: Array<keyof R>;
  $search?: Partial<{ [k in keyof R]: R[k] }>;
};

export const buildFindFilter =
  <R extends object = object>({ $in, $notNull, $search, ...filter }: TFindFilter<R>) =>
  (bd: Knex.QueryBuilder<R, R>) => {
    void bd.where(filter);
    if ($in) {
      Object.entries($in).forEach(([key, val]) => {
        if (val) {
          void bd.whereIn(key, val as never);
        }
      });
    }

    if ($notNull?.length) {
      $notNull.forEach((key) => {
        void bd.whereNotNull(key as string);
      });
    }

    if ($search) {
      Object.entries($search).forEach(([key, val]) => {
        if (val) {
          void bd.whereILike(key, val as never);
        }
      });
    }
    return bd;
  };

export type TOrmify<Tname extends keyof Tables> = {
  transaction: <T>(cb: (tx: Knex) => Promise<T>) => Promise<T>;
  findById: (id: string, tx?: Knex) => Promise<Tables[Tname]["base"]>;
  findOne: (filter: Partial<Tables[Tname]["base"]>, tx?: Knex) => Promise<Tables[Tname]["base"]>;
  create: (data: Tables[Tname]["insert"], tx?: Knex) => Promise<Tables[Tname]["base"]>;
  update: (
    filter: TFindFilter<Tables[Tname]["base"]>,
    {
      $incr,
      $decr,
      ...data
    }: Tables[Tname]["update"] & {
      $incr?: { [x in keyof Partial<Tables[Tname]["base"]>]: number };
      $decr?: { [x in keyof Partial<Tables[Tname]["base"]>]: number };
    },
    tx?: Knex
  ) => Promise<Tables[Tname]["base"][]>;
};

// What is ormify
// It is to inject typical operations like find, findOne, update, delete, create
// This will avoid writing most common ones each time
export const ormify = <DbOps extends object, Tname extends keyof Tables>(
  db: TDbClient,
  tableName: Tname,
  dal?: DbOps
): TOrmify<Tname> => ({
  transaction: async <T>(cb: (tx: Knex) => Promise<T>) =>
    db.transaction(async (trx) => {
      const res = await cb(trx);
      return res;
    }),
  findById: async (id, tx): Promise<Tables[Tname]["base"]> => {
    try {
      const result = await (tx || db.replicaNode())(tableName)
        .where({ id } as never)
        .first("*");
      return result as Tables[Tname]["base"];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find by id" });
    }
  },
  findOne: async (filter, tx): Promise<Tables[Tname]["base"]> => {
    try {
      const res = await (tx || db.replicaNode())(tableName).where(filter).first("*");
      return res as Tables[Tname]["base"];
    } catch (error) {
      throw new DatabaseError({ error, name: "Find one" });
    }
  },
  create: async (data, tx): Promise<Tables[Tname]["base"]> => {
    try {
      const [res] = await (tx || db)(tableName)
        .insert(data as never)
        .returning("*");
      return res as Tables[Tname]["base"];
    } catch (error) {
      throw new DatabaseError({ error, name: "Create" });
    }
  },
  update: async (filter, { $incr, $decr, ...data }, tx): Promise<Tables[Tname]["base"][]> => {
    try {
      const query = (tx || db)(tableName)
        .where(buildFindFilter(filter))
        .update(data as never)
        .returning("*");
      // increment and decrement operation in update
      if ($incr) {
        Object.entries($incr).forEach(([incrementField, incrementValue]) => {
          void query.increment(incrementField, incrementValue as number);
        });
      }
      if ($decr) {
        Object.entries($decr).forEach(([incrementField, incrementValue]) => {
          void query.decrement(incrementField, incrementValue as number);
        });
      }
      return (await query) as Tables[Tname]["base"][];
    } catch (error) {
      throw new DatabaseError({ error, name: "Update" });
    }
  },
  ...(dal || {})
});
