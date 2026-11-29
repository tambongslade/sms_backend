// Timetable history. A TeacherPeriod row (one assignment in one slot) is valid from
// valid_from to valid_to, both dates inclusive:
//   valid_from null = since the start of the year (rows from before history existed)
//   valid_to   null = still in the timetable today
// Changing or clearing a slot closes the old row (valid_to = the day before) and adds a
// new one from today, so past days keep the timetable they really had, and the
// attendance recorded against it.
//
// Plain reads of TeacherPeriod only see the current timetable: a Prisma middleware
// (config/db.ts) adds `valid_to: null` unless the query already says something about
// valid_from / valid_to (use the helpers below), or reads by id / updated_at (lookups and
// the server sync, which must see every row).

/** Dates are stored as UTC midnight of the school day. */
export const isoDay = (d: Date) => d.toISOString().slice(0, 10);

/** The school's calendar day (Cameroon, UTC+1) as UTC midnight. */
export function schoolTodayDate(): Date {
    const d = new Date(Date.now() + 60 * 60 * 1000);
    d.setUTCHours(0, 0, 0, 0);
    return d;
}

export function dayOnly(input: Date | string): Date {
    const d = typeof input === 'string' ? new Date(input.length === 10 ? `${input}T00:00:00Z` : input) : new Date(input);
    d.setUTCHours(0, 0, 0, 0);
    return d;
}

/** Rows in the timetable on `date`. */
export function activeOn(date: Date | string) {
    const d = dayOnly(date);
    return {
        AND: [
            { OR: [{ valid_from: null }, { valid_from: { lte: d } }] },
            { OR: [{ valid_to: null }, { valid_to: { gte: d } }] },
        ],
    };
}

/** Rows in the timetable on at least one day of [from, to]. */
export function activeBetween(from: Date | string, to: Date | string) {
    return {
        AND: [
            { OR: [{ valid_from: null }, { valid_from: { lte: dayOnly(to) } }] },
            { OR: [{ valid_to: null }, { valid_to: { gte: dayOnly(from) } }] },
        ],
    };
}

/** Every row, current or closed (for queries that sort it out themselves). */
export const ANY_VERSION = { valid_to: undefined } as const;

/** Is this row in the timetable on the day `iso` (YYYY-MM-DD)? */
export function isActiveOnIso(
    row: { valid_from?: Date | string | null; valid_to?: Date | string | null; validFrom?: string | null; validTo?: string | null },
    iso: string
): boolean {
    const raw = (v: Date | string | null | undefined) => (v == null ? null : typeof v === 'string' ? v.slice(0, 10) : isoDay(v));
    const from = raw(row.valid_from ?? row.validFrom);
    const to = raw(row.valid_to ?? row.validTo);
    return (from === null || from <= iso) && (to === null || to >= iso);
}

/** Does a Prisma where clause (at any depth) mention one of these keys? */
export function whereMentions(where: any, keys: string[]): boolean {
    if (!where || typeof where !== 'object') return false;
    if (Array.isArray(where)) return where.some((w) => whereMentions(w, keys));
    for (const k of Object.keys(where)) {
        if (keys.includes(k)) return true;
        if (whereMentions(where[k], keys)) return true;
    }
    return false;
}
