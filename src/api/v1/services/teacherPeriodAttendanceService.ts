// src/api/v1/services/teacherPeriodAttendanceService.ts
//
// DM evaluates a teacher during each scheduled period on a given date.
// Records presence (PRESENT/LATE/ABSENT) plus four behavioural checkboxes:
// well_dressed, class_management, punctuality, assiduity.
// Keyed on (teacher_period_id, date) — one record per timetable slot per day.

import prisma, {
    Prisma,
    TeacherPeriodAttendance,
    TeacherPeriodAttendanceStatus,
    DayOfWeek,
} from '../../../config/db';
import { getAcademicYearId } from '../../../utils/academicYear';
import { getFullSchoolTimetable } from './timetableService';
import { activeOn, isActiveOnIso } from '../../../utils/timetableValidity';
import { NOT_SUPER_MANAGER, withoutSuperManagers } from '../../../utils/hiddenUsers';

const DAY_INDEX_TO_ENUM: DayOfWeek[] = [
    'SUNDAY' as DayOfWeek,
    'MONDAY' as DayOfWeek,
    'TUESDAY' as DayOfWeek,
    'WEDNESDAY' as DayOfWeek,
    'THURSDAY' as DayOfWeek,
    'FRIDAY' as DayOfWeek,
    'SATURDAY' as DayOfWeek,
];

function normalizeDate(input: Date | string): Date {
    const d = typeof input === 'string' ? new Date(input) : new Date(input.getTime());
    if (Number.isNaN(d.getTime())) throw new Error('Invalid date');
    d.setUTCHours(0, 0, 0, 0);
    return d;
}

function dayOfWeekFromDate(d: Date): DayOfWeek {
    return DAY_INDEX_TO_ENUM[d.getUTCDay()];
}

// The school's calendar day (Cameroon, UTC+1, no daylight saving), as the UTC-midnight
// Date every attendance row is stored under. "Today" ends at midnight school time, not
// at midnight UTC (01:00 in Cameroon).
const SCHOOL_UTC_OFFSET_MS = 60 * 60 * 1000;
export function schoolToday(): Date {
    const d = new Date(Date.now() + SCHOOL_UTC_OFFSET_MS);
    d.setUTCHours(0, 0, 0, 0);
    return d;
}

// ---- Dean of Discipline sectors ----------------------------------------------
// Each Dean of Discipline sees and fills the Teachers Attendance Overview for their
// own sector only: the sub-classes assigned to them with "Assign classes to deans"
// (RoleAssignment role_type DEAN_OF_DISCIPLINE). These accounts (matched by email,
// the same on the school and online servers) see every sector. Override with
// TEACHER_OVERVIEW_EMAILS=a@x,b@y.
export const ALL_SECTOR_EMAILS = (process.env.TEACHER_OVERVIEW_EMAILS || 'pewingh@gmail.com')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);

// Roles that are never limited to a sector, even when they also hold the dean role.
const SECTOR_EXEMPT_ROLES = ['SUPER_MANAGER', 'MANAGER', 'PRINCIPAL', 'VICE_PRINCIPAL', 'SENIOR_DISCIPLINE_MASTER'];

/** A Dean of Discipline who works on their own sector only. */
export function isSectorDean(roles: string[]): boolean {
    return roles.includes('DEAN_OF_DISCIPLINE') && !roles.some((r) => SECTOR_EXEMPT_ROLES.includes(r));
}

export async function hasAllSectorAccess(userId: number): Promise<boolean> {
    const row = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
    return !!row?.email && ALL_SECTOR_EMAILS.includes(row.email.trim().toLowerCase());
}

/**
 * Sub-classes the viewer may SEE on the overview and its statistics:
 * null = every class (exempt roles and the all-sector accounts), otherwise the dean's sector.
 */
export async function getOverviewViewScope(userId: number, roles: string[], academicYearId?: number): Promise<number[] | null> {
    if (!isSectorDean(roles)) return null;
    if (await hasAllSectorAccess(userId)) return null;
    const yearId = academicYearId ?? (await getAcademicYearId());
    if (!yearId) throw new Error('No current academic year is set');
    return getDeanSubClassIds(userId, yearId);
}

const attendanceInclude = {
    teacher_period: {
        include: {
            period: true,
            subject: { select: { id: true, name: true, category: true } },
            sub_class: { include: { class: { select: { id: true, name: true } } } },
            teacher: { select: { id: true, name: true, matricule: true, phone: true } },
        },
    },
    recorded_by: { select: { id: true, name: true, matricule: true } },
} satisfies Prisma.TeacherPeriodAttendanceInclude;

/**
 * List a DM's day view: every TeacherPeriod scheduled for that date's day-of-week
 * (optionally filtered by sub_class_id) joined with any attendance already recorded.
 * When `restrictToSubClassIds` is provided the caller (DM) only sees those sub-classes.
 */
export async function listDayAttendance(opts: {
    date: Date | string;
    academic_year_id?: number;
    sub_class_id?: number;
    restrict_to_sub_class_ids?: number[]; // null/undefined = no restriction
}) {
    const yearId = opts.academic_year_id ?? (await getAcademicYearId());
    if (!yearId) throw new Error('No current academic year is set');

    const dateOnly = normalizeDate(opts.date);
    const dow = dayOfWeekFromDate(dateOnly);

    const subClassFilter: Prisma.IntFilter<'TeacherPeriod'> | number | undefined = (() => {
        if (opts.sub_class_id) {
            if (opts.restrict_to_sub_class_ids && !opts.restrict_to_sub_class_ids.includes(opts.sub_class_id)) {
                throw new Error('Access denied: you are not assigned as Discipline Master of this sub-class');
            }
            return opts.sub_class_id;
        }
        if (opts.restrict_to_sub_class_ids) {
            if (opts.restrict_to_sub_class_ids.length === 0) return -1; // impossible id -> empty result
            return { in: opts.restrict_to_sub_class_ids };
        }
        return undefined;
    })();

    const periods = await prisma.teacherPeriod.findMany({
        where: {
            academic_year_id: yearId,
            period: { day_of_week: dow },
            ...(subClassFilter !== undefined && { sub_class_id: subClassFilter as any }),
            // The timetable as it was that day (timetable history).
            ...activeOn(dateOnly),
        },
        include: {
            period: true,
            subject: { select: { id: true, name: true, category: true } },
            sub_class: { include: { class: { select: { id: true, name: true } } } },
            teacher: { select: { id: true, name: true, matricule: true, phone: true } },
        },
        orderBy: [{ sub_class_id: 'asc' }, { period: { start_time: 'asc' } }],
    });

    const teacherPeriodIds = periods.map((p) => p.id);
    const attendances = teacherPeriodIds.length
        ? await prisma.teacherPeriodAttendance.findMany({
              where: { teacher_period_id: { in: teacherPeriodIds }, date: dateOnly },
              include: { recorded_by: { select: { id: true, name: true, matricule: true } } },
          })
        : [];

    const byPeriodId = new Map<number, (typeof attendances)[number]>();
    for (const a of attendances) byPeriodId.set(a.teacher_period_id, a);

    return {
        date: dateOnly,
        day_of_week: dow,
        academic_year_id: yearId,
        periods: periods.map((p) => ({
            teacher_period_id: p.id,
            period: p.period,
            subject: p.subject,
            sub_class: p.sub_class,
            teacher: p.teacher,
            attendance: byPeriodId.get(p.id) ?? null,
        })),
    };
}

export async function getById(id: number): Promise<TeacherPeriodAttendance | null> {
    return prisma.teacherPeriodAttendance.findUnique({
        where: { id },
        include: attendanceInclude,
    });
}

export interface AttendanceEntryInput {
    teacher_period_id: number;
    status: TeacherPeriodAttendanceStatus;
    well_dressed?: boolean;
    class_management?: boolean;
    punctuality?: boolean;
    assiduity?: boolean;
    reason?: string;
    notes?: string;
}

/**
 * Bulk-upsert attendance rows for a single date. Every entry's teacher_period_id
 * must exist AND (if `restrict_to_sub_class_ids` is set) belong to a sub-class
 * the caller is DM of, AND the period's day_of_week must match `date`.
 */
export async function upsertAttendance(input: {
    date: Date | string;
    entries: AttendanceEntryInput[];
    recorded_by_id: number;
    academic_year_id?: number;
    restrict_to_sub_class_ids?: number[];
}) {
    if (!Array.isArray(input.entries) || input.entries.length === 0) {
        throw new Error('entries must be a non-empty array');
    }

    const yearId = input.academic_year_id ?? (await getAcademicYearId());
    if (!yearId) throw new Error('No current academic year is set');

    const dateOnly = normalizeDate(input.date);
    const dow = dayOfWeekFromDate(dateOnly);

    const teacherPeriodIds = Array.from(new Set(input.entries.map((e) => e.teacher_period_id)));
    if (teacherPeriodIds.some((id) => !Number.isInteger(id) || id <= 0)) {
        throw new Error('Every entry requires a valid teacher_period_id');
    }

    const teacherPeriods = await prisma.teacherPeriod.findMany({
        where: { id: { in: teacherPeriodIds }, academic_year_id: yearId },
        include: { period: { select: { day_of_week: true } } },
    });
    const byId = new Map(teacherPeriods.map((tp) => [tp.id, tp]));

    for (const entry of input.entries) {
        const tp = byId.get(entry.teacher_period_id);
        if (!tp) {
            throw new Error(`TeacherPeriod ${entry.teacher_period_id} not found for the current academic year`);
        }
        if (tp.period.day_of_week !== dow) {
            throw new Error(
                `TeacherPeriod ${entry.teacher_period_id} is scheduled on ${tp.period.day_of_week}, not ${dow}`
            );
        }
        if (!isActiveOnIso(tp, dateOnly.toISOString().slice(0, 10))) {
            throw new Error(`TeacherPeriod ${entry.teacher_period_id} was not in the timetable on that day`);
        }
        if (input.restrict_to_sub_class_ids && !input.restrict_to_sub_class_ids.includes(tp.sub_class_id)) {
            throw new Error(
                `Access denied: sub-class ${tp.sub_class_id} is not one of your assigned sub-classes`
            );
        }
    }

    const results = await prisma.$transaction(
        input.entries.map((entry) =>
            prisma.teacherPeriodAttendance.upsert({
                where: {
                    teacher_period_id_date: {
                        teacher_period_id: entry.teacher_period_id,
                        date: dateOnly,
                    },
                },
                create: {
                    teacher_period_id: entry.teacher_period_id,
                    academic_year_id: yearId,
                    date: dateOnly,
                    status: entry.status,
                    well_dressed: entry.well_dressed ?? false,
                    class_management: entry.class_management ?? false,
                    punctuality: entry.punctuality ?? false,
                    assiduity: entry.assiduity ?? false,
                    reason: entry.reason?.trim() || null,
                    notes: entry.notes?.trim() || null,
                    recorded_by_id: input.recorded_by_id,
                },
                update: {
                    status: entry.status,
                    well_dressed: entry.well_dressed ?? false,
                    class_management: entry.class_management ?? false,
                    punctuality: entry.punctuality ?? false,
                    assiduity: entry.assiduity ?? false,
                    reason: entry.reason?.trim() || null,
                    notes: entry.notes?.trim() || null,
                    recorded_by_id: input.recorded_by_id,
                },
                include: attendanceInclude,
            })
        )
    );

    return { date: dateOnly, academic_year_id: yearId, records: results };
}

export interface UpdateAttendanceInput {
    status?: TeacherPeriodAttendanceStatus;
    well_dressed?: boolean;
    class_management?: boolean;
    punctuality?: boolean;
    assiduity?: boolean;
    reason?: string | null;
    notes?: string | null;
}

export async function updateAttendance(
    id: number,
    patch: UpdateAttendanceInput,
    opts: { restrict_to_sub_class_ids?: number[] }
): Promise<TeacherPeriodAttendance> {
    const existing = await prisma.teacherPeriodAttendance.findUnique({
        where: { id },
        include: { teacher_period: { select: { sub_class_id: true } } },
    });
    if (!existing) throw new Error(`TeacherPeriodAttendance ${id} not found`);

    if (
        opts.restrict_to_sub_class_ids &&
        !opts.restrict_to_sub_class_ids.includes(existing.teacher_period.sub_class_id)
    ) {
        throw new Error('Access denied: this record belongs to a sub-class you are not assigned to');
    }

    return prisma.teacherPeriodAttendance.update({
        where: { id },
        data: {
            ...(patch.status !== undefined && { status: patch.status }),
            ...(patch.well_dressed !== undefined && { well_dressed: patch.well_dressed }),
            ...(patch.class_management !== undefined && { class_management: patch.class_management }),
            ...(patch.punctuality !== undefined && { punctuality: patch.punctuality }),
            ...(patch.assiduity !== undefined && { assiduity: patch.assiduity }),
            ...(patch.reason !== undefined && { reason: patch.reason?.toString().trim() || null }),
            ...(patch.notes !== undefined && { notes: patch.notes?.toString().trim() || null }),
        },
        include: attendanceInclude,
    });
}

export async function deleteAttendance(
    id: number,
    opts: { restrict_to_sub_class_ids?: number[] }
): Promise<void> {
    const existing = await prisma.teacherPeriodAttendance.findUnique({
        where: { id },
        include: { teacher_period: { select: { sub_class_id: true } } },
    });
    if (!existing) throw new Error(`TeacherPeriodAttendance ${id} not found`);

    if (
        opts.restrict_to_sub_class_ids &&
        !opts.restrict_to_sub_class_ids.includes(existing.teacher_period.sub_class_id)
    ) {
        throw new Error('Access denied: this record belongs to a sub-class you are not assigned to');
    }

    await prisma.teacherPeriodAttendance.delete({ where: { id } });
}

/**
 * Resolve the list of sub-classes the caller may RECORD teacher attendance for in the
 * given academic year. Returns `null` when the caller has a bypass role (no restriction).
 * A Discipline Master: their DM classes. A Dean of Discipline: their sector (plus any DM
 * classes they also hold) -- also for the all-sector accounts, who may view every sector
 * but fill only their own.
 */
export async function getDmSubClassRestriction(
    userId: number,
    roles: string[],
    academicYearId?: number
): Promise<number[] | null> {
    const BYPASS = new Set(['SUPER_MANAGER', 'MANAGER', 'PRINCIPAL', 'VICE_PRINCIPAL', 'SENIOR_DISCIPLINE_MASTER']);
    if (roles.some((r) => BYPASS.has(r))) return null;

    const yearId = academicYearId ?? (await getAcademicYearId());
    if (!yearId) throw new Error('No current academic year is set');

    const assignments = await prisma.roleAssignment.findMany({
        where: {
            user_id: userId,
            role_type: isSectorDean(roles) ? { in: ['DISCIPLINE_MASTER', 'DEAN_OF_DISCIPLINE'] } : 'DISCIPLINE_MASTER',
            academic_year_id: yearId,
            sub_class_id: { not: null },
        },
        select: { sub_class_id: true },
    });
    return Array.from(new Set(assignments.map((a) => a.sub_class_id as number)));
}

/**
 * Weekly teacher-attendance overview, shaped like the school-wide timetable:
 * the full-school timetable (bell-schedule groups, sub-class columns, the
 * teacher+subject in every slot -- exactly what /timetables/full-school
 * returns) plus the attendance the discipline masters recorded for that week.
 * Slot ids are TeacherPeriod ids, so the client joins
 * attendance[].teacher_period_id + date onto slot.id + the day column.
 * Read-only: nothing is stored here, a record a DM saves shows up on the next
 * fetch. (/timetables/full-school itself is not open to the Dean of Discipline,
 * hence this endpoint.)
 */
export async function getWeekOverview(opts: {
    week_start: Date | string;
    academic_year_id?: number;
    viewer_id?: number;
    /** null/undefined = whole school; otherwise only these sub-classes (a dean's sector). */
    view_scope?: number[] | null;
}) {
    const yearId = opts.academic_year_id ?? (await getAcademicYearId());
    if (!yearId) throw new Error('No current academic year is set');

    // Snap any date in the week back to its Monday (UTC, like every other date here).
    const anchor = normalizeDate(opts.week_start);
    const back = (anchor.getUTCDay() + 6) % 7; // Mon=0 ... Sun=6
    const weekStart = new Date(anchor.getTime() - back * 86400000);
    const days = Array.from({ length: 7 }, (_, i) => {
        const date = new Date(weekStart.getTime() + i * 86400000);
        return { date: date.toISOString().slice(0, 10), day_of_week: dayOfWeekFromDate(date) };
    });
    const weekEnd = new Date(weekStart.getTime() + 6 * 86400000);

    const scope = opts.view_scope ?? null;
    const weekDates = Object.fromEntries(days.map((d) => [d.day_of_week, d.date]));
    const [fullTimetable, attendances, mine] = await Promise.all([
        getFullSchoolTimetable(yearId, { weekDates }),
        prisma.teacherPeriodAttendance.findMany({
            where: {
                academic_year_id: yearId,
                date: { gte: weekStart, lte: weekEnd },
                ...(scope && { teacher_period: { sub_class_id: { in: scope } } }),
            },
            include: { recorded_by: { select: { id: true, name: true } } },
        }),
        // The viewer's own classes, when they are a Dean of Discipline with assignments.
        opts.viewer_id ? getDeanSubClassIds(opts.viewer_id, yearId) : Promise.resolve([] as number[]),
    ]);
    const timetable = scope ? scopeTimetable(fullTimetable, scope) : fullTimetable;

    return {
        ...timetable,
        my_sub_class_ids: mine,
        // 'sector' = the viewer only sees (and fills) their own sector.
        scope: scope ? 'sector' : 'all',
        week_start: days[0].date,
        week_end: days[6].date,
        today: isoDay(schoolToday()),
        // Deans may fill / change today's attendance until this time (school time).
        dean_edit_close_time: DEAN_EDIT_CLOSE_TIME,
        dean_edit_open: deanEditOpenNow(),
        days,
        attendance: attendances.map((a) => ({
            id: a.id,
            teacher_period_id: a.teacher_period_id,
            date: a.date.toISOString().slice(0, 10),
            status: a.status,
            reason: a.reason,
            recorded_by: a.recorded_by,
        })),
    };
}

/** The full-school timetable cut down to the given sub-classes. */
function scopeTimetable<T extends { subclasses: { subClass: { id: number }; slots: any[] }[]; timetableSlots?: any[] }>(
    timetable: T,
    subClassIds: number[]
): T {
    const keep = new Set(subClassIds);
    const subclasses = timetable.subclasses.filter((b) => keep.has(b.subClass.id));
    return { ...timetable, subclasses, timetableSlots: subclasses.flatMap((b) => b.slots) };
}

// ---- Dean of Discipline class assignments -----------------------------------
// Stored in RoleAssignment (role_type DEAN_OF_DISCIPLINE + sub_class_id + year),
// the same table DM assignments use, so no schema change.

/** Sub-class ids assigned to a Dean of Discipline for the year. */
export async function getDeanSubClassIds(userId: number, yearId: number): Promise<number[]> {
    const rows = await prisma.roleAssignment.findMany({
        where: {
            user_id: userId,
            role_type: 'DEAN_OF_DISCIPLINE',
            academic_year_id: yearId,
            sub_class_id: { not: null },
        },
        select: { sub_class_id: true },
    });
    return rows.map((r) => r.sub_class_id as number);
}

/** Every user holding the DEAN_OF_DISCIPLINE role, with their assigned sub-classes. */
export async function listDeansWithAssignments(academicYearId?: number) {
    const yearId = academicYearId ?? (await getAcademicYearId());
    if (!yearId) throw new Error('No current academic year is set');

    const deans = await prisma.user.findMany({
        where: withoutSuperManagers({ user_roles: { some: { role: 'DEAN_OF_DISCIPLINE' } } }),
        select: { id: true, name: true, matricule: true },
        orderBy: { name: 'asc' },
    });
    const assignments = await prisma.roleAssignment.findMany({
        where: {
            role_type: 'DEAN_OF_DISCIPLINE',
            academic_year_id: yearId,
            sub_class_id: { not: null },
            user_id: { in: deans.map((d) => d.id) },
        },
        select: { user_id: true, sub_class_id: true },
    });
    return {
        academic_year_id: yearId,
        deans: deans.map((d) => ({
            ...d,
            sub_class_ids: assignments.filter((a) => a.user_id === d.id).map((a) => a.sub_class_id as number),
        })),
    };
}

/**
 * Replace a Dean of Discipline's assigned sub-classes for the year with exactly
 * the given set (idempotent; an empty list clears them).
 */
export async function setDeanSubClasses(userId: number, subClassIds: number[], academicYearId?: number) {
    const yearId = academicYearId ?? (await getAcademicYearId());
    if (!yearId) throw new Error('No current academic year is set');

    const dean = await prisma.user.findFirst({
        where: { id: userId, user_roles: { some: { role: 'DEAN_OF_DISCIPLINE' } } },
        select: { id: true },
    });
    if (!dean) throw new Error(`User ${userId} not found or does not have the DEAN_OF_DISCIPLINE role.`);

    const wanted = Array.from(new Set(subClassIds));
    if (wanted.length) {
        const found = await prisma.subClass.count({ where: { id: { in: wanted } } });
        if (found !== wanted.length) throw new Error('One or more sub-classes were not found.');
    }

    await prisma.$transaction([
        prisma.roleAssignment.deleteMany({
            where: { user_id: userId, role_type: 'DEAN_OF_DISCIPLINE', academic_year_id: yearId },
        }),
        ...(wanted.length
            ? [
                  prisma.roleAssignment.createMany({
                      data: wanted.map((sub_class_id) => ({
                          user_id: userId,
                          role_type: 'DEAN_OF_DISCIPLINE' as const,
                          sub_class_id,
                          academic_year_id: yearId,
                      })),
                  }),
              ]
            : []),
    ]);
    return { user_id: userId, academic_year_id: yearId, sub_class_ids: wanted };
}

/**
 * Bulk "mark all present" for ONE day. Creates a PRESENT record (all four conduct
 * checks positive, like a fresh row on the DM screen) for every teacher period
 * scheduled that day that has no attendance record yet. It never touches a
 * period that already has a record, so a Late / Absent a DM saved is kept, and
 * it is safe to press twice. Future days are refused.
 *
 * sub_class_ids narrows the scope (the caller's tab); restrict_to_sub_class_ids
 * is the role-based limit (a Discipline Master's assigned classes) and always wins.
 */
export async function markAllPresentForDay(input: {
    date: Date | string;
    recorded_by_id: number;
    academic_year_id?: number;
    sub_class_ids?: number[];
    restrict_to_sub_class_ids?: number[];
}) {
    const yearId = input.academic_year_id ?? (await getAcademicYearId());
    if (!yearId) throw new Error('No current academic year is set');

    const dateOnly = normalizeDate(input.date);
    const todayOnly = schoolToday();
    if (dateOnly.getTime() > todayOnly.getTime()) {
        throw new Error('Cannot mark attendance for a future day.');
    }
    const dow = dayOfWeekFromDate(dateOnly);

    // Effective sub-class scope = requested scope, capped by the role restriction.
    let scope: number[] | undefined = input.sub_class_ids && input.sub_class_ids.length ? input.sub_class_ids : undefined;
    if (input.restrict_to_sub_class_ids) {
        scope = scope
            ? scope.filter((id) => input.restrict_to_sub_class_ids!.includes(id))
            : input.restrict_to_sub_class_ids;
        if (scope.length === 0) throw new Error('Access denied: none of these sub-classes are assigned to you');
    }

    const periods = await prisma.teacherPeriod.findMany({
        where: {
            academic_year_id: yearId,
            teacher_id: { not: null },
            period: { day_of_week: dow },
            ...(scope && { sub_class_id: { in: scope } }),
            ...activeOn(dateOnly),
        },
        select: { id: true },
    });

    if (periods.length === 0) {
        return { date: dateOnly, academic_year_id: yearId, total: 0, created: 0, already_recorded: 0 };
    }

    // skipDuplicates + the (teacher_period_id, date) unique key make this atomic:
    // a record saved a moment ago by a DM is skipped, never overwritten.
    const result = await prisma.teacherPeriodAttendance.createMany({
        data: periods.map((p) => ({
            teacher_period_id: p.id,
            academic_year_id: yearId,
            date: dateOnly,
            status: 'PRESENT' as TeacherPeriodAttendanceStatus,
            well_dressed: true,
            class_management: true,
            punctuality: true,
            assiduity: true,
            recorded_by_id: input.recorded_by_id,
        })),
        skipDuplicates: true,
    });

    return {
        date: dateOnly,
        academic_year_id: yearId,
        total: periods.length,
        created: result.count,
        already_recorded: periods.length - result.count,
    };
}

// ---- Dean of Discipline: current day only, until 7 PM ------------------------------
// A Dean of Discipline records teacher attendance daily: TODAY only, and can add or change
// it until 7:00 PM school time; then the day is closed and counted as it stands. Never past
// or future days. Executives, principal and vice principal can correct any day even if they
// also hold the dean role. (The Discipline Coordinator role does not exempt a dean.)
// Override the closing time with DEAN_EDIT_CLOSE_TIME=HH:MM.
const ANY_DAY_ROLES = ['SUPER_MANAGER', 'MANAGER', 'PRINCIPAL', 'VICE_PRINCIPAL'];

export const DEAN_EDIT_CLOSE_TIME = /^\d{1,2}:\d{2}$/.test(process.env.DEAN_EDIT_CLOSE_TIME || '')
    ? (process.env.DEAN_EDIT_CLOSE_TIME as string).padStart(5, '0')
    : '19:00';

/** True until the closing time (school time) today. */
export function deanEditOpenNow(): boolean {
    const [h, m] = DEAN_EDIT_CLOSE_TIME.split(':').map(Number);
    const schoolNow = new Date(Date.now() + SCHOOL_UTC_OFFSET_MS);
    return schoolNow.getUTCHours() * 60 + schoolNow.getUTCMinutes() < h * 60 + m;
}

const closeLabel = () => {
    const [h, m] = DEAN_EDIT_CLOSE_TIME.split(':').map(Number);
    return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
};

export function mustBeTodayOnly(roles: string[]): boolean {
    return roles.includes('DEAN_OF_DISCIPLINE') && !roles.some((r) => ANY_DAY_ROLES.includes(r));
}

/** Throws "Access denied: ..." (mapped to 403) when a today-only role targets any other day, or after closing time. */
export function assertTodayOnly(roles: string[], date: Date | string): void {
    if (!mustBeTodayOnly(roles)) return;
    if (normalizeDate(date).getTime() !== schoolToday().getTime()) {
        throw new Error(
            `Access denied: a Dean of Discipline can only fill teacher attendance for today, until ${closeLabel()}.`
        );
    }
    if (!deanEditOpenNow()) {
        throw new Error(`Access denied: today's teacher attendance closed at ${closeLabel()}. It can no longer be changed.`);
    }
}

/** Same rule for an existing record addressed by id (edit / remove): its day must be today. */
export async function assertRecordEditableToday(id: number, roles: string[]): Promise<void> {
    if (!mustBeTodayOnly(roles)) return;
    const rec = await prisma.teacherPeriodAttendance.findUnique({ where: { id }, select: { date: true } });
    if (rec) assertTodayOnly(roles, rec.date);
}

// ---- Period statistics (Teachers Attendance Overview) -----------------------
// For the day, the Monday-Sunday week and the calendar month around `anchor`:
// how many timetabled periods (teaching slots with a teacher) had to be taught,
// and how many were recorded present / late / absent, not recorded yet (due) or
// still to come -- per sub-class and per teacher. Days outside the year's
// teaching terms, and holiday terms (school-wide or for that class), don't count.
// Read-only, built from the same timetable + attendance as getWeekOverview.

export interface PeriodCounts {
    scheduled: number;
    present: number;
    late: number;
    absent: number;
    not_recorded: number;
    upcoming: number;
}

const emptyCounts = (): PeriodCounts => ({ scheduled: 0, present: 0, late: 0, absent: 0, not_recorded: 0, upcoming: 0 });
const isoDay = (d: Date) => d.toISOString().slice(0, 10);

export async function getPeriodStats(opts: {
    anchor: Date | string;
    academic_year_id?: number;
    view_scope?: number[] | null;
    /** Optional custom range (inclusive), returned as `custom`. One year at most. */
    from?: Date | string | null;
    to?: Date | string | null;
}) {
    const yearId = opts.academic_year_id ?? (await getAcademicYearId());
    if (!yearId) throw new Error('No current academic year is set');

    const anchor = normalizeDate(opts.anchor);
    const back = (anchor.getUTCDay() + 6) % 7; // Mon=0 ... Sun=6
    const weekStart = new Date(anchor.getTime() - back * 86400000);
    const weekEnd = new Date(weekStart.getTime() + 6 * 86400000);
    const monthStart = new Date(Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth(), 1));
    const monthEnd = new Date(Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth() + 1, 0));
    let customRange: { start: Date; end: Date } | null = null;
    if (opts.from && opts.to) {
        let start = normalizeDate(opts.from);
        let end = normalizeDate(opts.to);
        if (start > end) [start, end] = [end, start];
        if ((end.getTime() - start.getTime()) / 86400000 > 366) throw new Error('Choose a range of one year at most.');
        customRange = { start, end };
    }
    let from = weekStart < monthStart ? weekStart : monthStart;
    let to = weekEnd > monthEnd ? weekEnd : monthEnd;
    if (customRange) {
        if (customRange.start < from) from = customRange.start;
        if (customRange.end > to) to = customRange.end;
    }

    const [fullTimetable, attendances, terms] = await Promise.all([
        // Every version of the timetable used in the range (timetable history); each slot
        // is counted only on the days it was in the timetable.
        getFullSchoolTimetable(yearId, { from, to }),
        prisma.teacherPeriodAttendance.findMany({
            where: { academic_year_id: yearId, date: { gte: from, lte: to } },
            select: { teacher_period_id: true, date: true, status: true },
        }),
        prisma.term.findMany({
            where: { academic_year_id: yearId },
            select: { start_date: true, end_date: true, is_holiday: true, term_classes: { select: { class_id: true } } },
        }),
    ]);

    const span = (t: { start_date: Date | null; end_date: Date | null }) =>
        t.start_date && t.end_date ? { from: isoDay(normalizeDate(t.start_date)), to: isoDay(normalizeDate(t.end_date)) } : null;
    const teaching = terms.filter((t) => !t.is_holiday).map(span).filter(Boolean) as { from: string; to: string }[];
    const holidays = terms
        .filter((t) => t.is_holiday)
        .map((t) => ({ range: span(t), classIds: t.term_classes.map((c) => c.class_id) }))
        .filter((h) => h.range) as { range: { from: string; to: string }; classIds: number[] }[];
    const isSchoolDay = (date: string, classId: number) => {
        if (teaching.length && !teaching.some((r) => date >= r.from && date <= r.to)) return false;
        return !holidays.some((h) => date >= h.range.from && date <= h.range.to && (h.classIds.length === 0 || h.classIds.includes(classId)));
    };

    // A dean with a sector only counts their own classes.
    const timetable = opts.view_scope ? scopeTimetable(fullTimetable, opts.view_scope) : fullTimetable;

    const statusByKey = new Map<string, string>();
    for (const a of attendances) statusByKey.set(`${a.teacher_period_id}|${isoDay(a.date)}`, a.status);

    // Teaching slots with a teacher, grouped by weekday.
    type Slot = {
        id: number; teacherId: number; teacherName: string; subClassId: number; classId: number;
        /** "08:00-09:00": the time of the period, to spot one teacher taking several classes at once. */
        time: string;
        validFrom: string | null;
        validTo: string | null;
    };
    const slotsByDay = new Map<string, Slot[]>();
    const subClassInfo = new Map<number, { id: number; name: string; class_name: string }>();
    for (const block of timetable.subclasses) {
        subClassInfo.set(block.subClass.id, { id: block.subClass.id, name: block.subClass.name, class_name: block.subClass.className });
        for (const s of block.slots) {
            if (s.periodType && s.periodType !== 'TEACHING') continue;
            if (!s.teacherId) continue;
            const list = slotsByDay.get(s.day) ?? [];
            list.push({
                id: s.id, teacherId: s.teacherId, teacherName: s.teacherName || '',
                subClassId: block.subClass.id, classId: block.subClass.classId,
                time: `${s.periodStartTime ?? ''}-${s.periodEndTime ?? ''}`,
                validFrom: s.validFrom, validTo: s.validTo,
            });
            slotsByDay.set(s.day, list);
        }
    }

    const today = isoDay(schoolToday()); // Cameroon (UTC+1) date

    // When one teacher takes several classes at the same time (Sports, Guidance and
    // Counselling...), that is ONE hour for the teacher, whatever is marked in each class:
    // the best mark wins (present > late > absent > not recorded > still to come).
    const RANK: Record<string, number> = { present: 5, late: 4, absent: 3, not_recorded: 2, upcoming: 1 };

    const build = (start: Date, end: Date) => {
        const totals = emptyCounts();
        const bySub = new Map<number, PeriodCounts>();
        const byTeacher = new Map<number, PeriodCounts & { name: string }>();
        // teacher|date|time -> the teacher's mark for that hour
        const hours = new Map<string, { teacherId: number; name: string; field: keyof PeriodCounts }>();
        let combined = 0;
        for (let d = start.getTime(); d <= end.getTime(); d += 86400000) {
            const date = new Date(d);
            const iso = isoDay(date);
            for (const slot of slotsByDay.get(dayOfWeekFromDate(date)) ?? []) {
                if (!isSchoolDay(iso, slot.classId)) continue;
                if (!isActiveOnIso(slot, iso)) continue; // not in the timetable that day
                const status = statusByKey.get(`${slot.id}|${iso}`);
                const field: keyof PeriodCounts = status === 'PRESENT' ? 'present' : status === 'LATE' ? 'late' : status === 'ABSENT' ? 'absent'
                    : iso <= today ? 'not_recorded' : 'upcoming';
                // Each class still counts its own period.
                const sub = bySub.get(slot.subClassId) ?? emptyCounts();
                sub.scheduled += 1;
                sub[field] += 1;
                bySub.set(slot.subClassId, sub);
                // The teacher (and the totals) count the hour once.
                const key = `${slot.teacherId}|${iso}|${slot.time}`;
                const prev = hours.get(key);
                if (!prev) hours.set(key, { teacherId: slot.teacherId, name: slot.teacherName, field });
                else {
                    combined += 1;
                    if (RANK[field] > RANK[prev.field]) prev.field = field;
                }
            }
        }
        for (const h of hours.values()) {
            const tch = byTeacher.get(h.teacherId) ?? { ...emptyCounts(), name: h.name };
            for (const c of [totals, tch]) { c.scheduled += 1; c[h.field] += 1; }
            byTeacher.set(h.teacherId, tch);
        }
        return {
            from: isoDay(start),
            to: isoDay(end),
            totals,
            /** Class periods folded into another class's hour (combined classes). */
            combined_periods: combined,
            by_sub_class: Array.from(bySub.entries()).map(([id, c]) => ({ ...subClassInfo.get(id)!, ...c })),
            by_teacher: Array.from(byTeacher.entries())
                .map(([id, c]) => ({ id, ...c }))
                .sort((a, b) => a.name.localeCompare(b.name)),
        };
    };

    return {
        academic_year_id: yearId,
        anchor: isoDay(anchor),
        today,
        day: build(anchor, anchor),
        week: build(weekStart, weekEnd),
        month: build(monthStart, monthEnd),
        custom: customRange ? build(customRange.start, customRange.end) : null,
    };
}
