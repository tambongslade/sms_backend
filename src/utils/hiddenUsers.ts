// Super Manager accounts are for the owners and for testing: they hold every role
// (teacher, dean, discipline master...) but must never appear on the school's lists of
// people -- personnel, teachers, deans, discipline masters, rosters, contacts, counts.
// Use these filters in LIST queries only. Looking a user up by id (names on records,
// login, notifications sent to Super Managers, the server sync) must stay unfiltered.

/** Prisma `where` fragment for User: not a Super Manager (in any academic year). */
export const NOT_SUPER_MANAGER = { user_roles: { none: { role: 'SUPER_MANAGER' as const } } };

/** A User `where` with Super Managers left out. */
export function withoutSuperManagers<T extends object>(where?: T): T & { AND: any[] } {
    const base: any = where ? { ...where } : {};
    const and = Array.isArray(base.AND) ? base.AND : base.AND ? [base.AND] : [];
    return { ...base, AND: [...and, NOT_SUPER_MANAGER] };
}

/** Prisma `where` fragment for rows that point at a user (UserRole, RoleAssignment...). */
export const USER_NOT_SUPER_MANAGER = { user: NOT_SUPER_MANAGER };
