// Fee defaulters over time (Super Manager > Fee Defaulters > Statistics).
//
// For every day of a range, the position the school was in on that day, rebuilt from the
// payment dates: what each student had paid by then is what they have paid now minus the
// payments dated after that day (so amounts entered without a receipt, e.g. imported
// balances, count as paid from the start). Students count from their enrolment date.
// Withdrawn students are left out, like on the defaulters list.
//
// Two kinds of defaulter are counted each day:
//   notFullyPaid - owes part of the year's fees (the definition of the Fee Defaulters list)
//   behind       - owes part of what was due by that day: registration from enrolment, then each
//                  installment from its due date (the terms' fee deadlines in Academic Years;
//                  Form 5 / Upper Sixth pay in 2 installments, see utils/installments.ts)

import prisma from '../../../config/db';
import { getCurrentAcademicYear } from '../../../utils/academicYear';
import { installmentCount, schoolDay, splitInstallments } from '../../../utils/installments';
import { ACTIVE_FEE_ROW_WHERE } from './feeOutstandingService';

const DAY = 86400000;
const MAX_DAYS = 400;
const isoOf = (t: number) => new Date(t).toISOString().slice(0, 10);
const dayStart = (iso: string) => Date.parse(`${iso}T00:00:00Z`);
const round1 = (n: number) => Math.round(n * 10) / 10;

export interface FeeDefaulterDay {
    date: string;
    enrolled: number;
    notFullyPaid: number;
    behind: number;
    /** Paid by the end of the day / billed for the year / due by that day (enrolled students). */
    collected: number;
    expected: number;
    due: number;
    /** Payments dated that day. */
    collectedThatDay: number;
    paymentsThatDay: number;
    pctCollected: number | null;
    pctOfDue: number | null;
}

interface Student {
    classKey: string;
    className: string;
    enrolledFrom: string;
    expected: number;
    /** Paid as of now; earlier days subtract the payments dated after them. */
    paidNow: number;
    /** Payments in date order: [day, amount]. */
    payments: [string, number][];
    /** Cumulative amount due once each step applies: [from day, amount due]. */
    dueSteps: [string, number][];
}

export async function getFeeDefaulterStats(opts: { academicYearId?: number; from?: string; to?: string } = {}) {
    const year = opts.academicYearId
        ? await prisma.academicYear.findUnique({ where: { id: opts.academicYearId } })
        : await getCurrentAcademicYear();
    if (!year) throw new Error('No academic year found');

    const today = schoolDay(new Date());
    const yearStart = year.start_date ? schoolDay(year.start_date) : today;
    const yearEnd = year.end_date ? schoolDay(year.end_date) : today;
    let to = opts.to && /^\d{4}-\d{2}-\d{2}$/.test(opts.to) ? opts.to : today;
    if (to > today) to = today;
    if (to > yearEnd) to = yearEnd;
    let from = opts.from && /^\d{4}-\d{2}-\d{2}$/.test(opts.from) ? opts.from : yearStart;
    if (from > to) from = to;
    if ((dayStart(to) - dayStart(from)) / DAY > MAX_DAYS) from = isoOf(dayStart(to) - MAX_DAYS * DAY);

    const [feeRows, terms] = await Promise.all([
        prisma.schoolFees.findMany({
            where: { AND: [{ academic_year_id: year.id }, ACTIVE_FEE_ROW_WHERE] },
            select: {
                enrollment_id: true,
                amount_expected: true,
                amount_paid: true,
                is_new_student: true,
                enrollment: {
                    select: {
                        enrollment_date: true,
                        class: {
                            select: {
                                id: true, name: true,
                                first_term_fee: true, second_term_fee: true, third_term_fee: true,
                                new_student_fee: true, old_student_fee: true, miscellaneous_fee: true,
                            },
                        },
                        sub_class: { select: { class: { select: { id: true, name: true } } } },
                    },
                },
            },
        }),
        prisma.term.findMany({
            where: { academic_year_id: year.id, is_holiday: false },
            orderBy: [{ start_date: 'asc' }, { id: 'asc' }],
            select: { name: true, fee_deadline: true },
        }),
    ]);

    // One student per enrolment, all fee rows together.
    const byEnrollment = new Map<number, Student & { schedule: any; isNew: boolean | null }>();
    for (const row of feeRows) {
        const e = row.enrollment;
        const cls = e?.sub_class?.class ?? e?.class ?? null;
        const s = byEnrollment.get(row.enrollment_id);
        if (s) {
            s.expected += row.amount_expected || 0;
            s.paidNow += row.amount_paid || 0;
            continue;
        }
        const c = e?.class;
        byEnrollment.set(row.enrollment_id, {
            classKey: cls ? String(cls.id) : 'none',
            className: cls?.name || 'Unassigned',
            enrolledFrom: e?.enrollment_date ? schoolDay(e.enrollment_date) : yearStart,
            expected: row.amount_expected || 0,
            paidNow: row.amount_paid || 0,
            payments: [],
            dueSteps: [],
            isNew: row.is_new_student,
            schedule: {
                registration: (row.is_new_student ? c?.new_student_fee || 0 : c?.old_student_fee || 0) + (c?.miscellaneous_fee || 0),
                first: c?.first_term_fee || 0,
                second: c?.second_term_fee || 0,
                third: c?.third_term_fee || 0,
            },
        });
    }

    const ids = Array.from(byEnrollment.keys());
    const payments = ids.length
        ? await prisma.paymentTransaction.findMany({
            where: { academic_year_id: year.id, enrollment_id: { in: ids } },
            select: { enrollment_id: true, amount: true, payment_date: true },
        })
        : [];
    for (const p of payments) byEnrollment.get(p.enrollment_id)?.payments.push([schoolDay(p.payment_date), p.amount || 0]);

    const deadlines = terms.map((t) => (t.fee_deadline ? schoolDay(t.fee_deadline) : null));
    const students: Student[] = [];
    for (const s of byEnrollment.values()) {
        s.payments.sort((a, b) => a[0].localeCompare(b[0]));
        // What is due once each step applies: registration from enrolment, then each installment
        // from its due date (cumulative amounts, as on the defaulters list).
        const count = installmentCount(s.className);
        const split = splitInstallments(s.schedule, s.expected, 0, count);
        const steps: [string, number][] = [[s.enrolledFrom, split.registration.expected]];
        const cumulative = [split.first.cumulativeExpected, split.second.cumulativeExpected, split.third.cumulativeExpected];
        for (let i = 0; i < count; i++) {
            const d = deadlines[i];
            if (d) steps.push([d < s.enrolledFrom ? s.enrolledFrom : d, i === count - 1 ? s.expected : cumulative[i]]);
        }
        steps.sort((a, b) => a[0].localeCompare(b[0]));
        s.dueSteps = steps;
        students.push(s);
    }

    // Payments dated after `day`, per student, walked backwards from now.
    const paidOn = (s: Student, day: string) => {
        let later = 0;
        for (let i = s.payments.length - 1; i >= 0 && s.payments[i][0] > day; i--) later += s.payments[i][1];
        return Math.max(s.paidNow - later, 0);
    };
    const dueOn = (s: Student, day: string) => {
        let due = 0;
        for (const [d, amount] of s.dueSteps) if (d <= day) due = Math.max(due, amount);
        return due;
    };

    const days: FeeDefaulterDay[] = [];
    for (let t = dayStart(from); t <= dayStart(to); t += DAY) {
        const day = isoOf(t);
        let enrolled = 0, notFullyPaid = 0, behind = 0, collected = 0, expected = 0, due = 0, dueCollected = 0, collectedThatDay = 0, paymentsThatDay = 0;
        for (const s of students) {
            for (const [d, amount] of s.payments) if (d === day) { collectedThatDay += amount; paymentsThatDay++; }
            if (s.enrolledFrom > day) continue;
            enrolled++;
            const paid = paidOn(s, day);
            const owedDue = dueOn(s, day);
            collected += Math.min(paid, s.expected);
            expected += s.expected;
            due += owedDue;
            // Of what each student owed by then, how much they had paid (never more than owed).
            dueCollected += Math.min(paid, owedDue);
            if (s.expected - paid > 0.5) notFullyPaid++;
            if (owedDue - paid > 0.5) behind++;
        }
        days.push({
            date: day, enrolled, notFullyPaid, behind,
            collected: Math.round(collected), expected: Math.round(expected), due: Math.round(due),
            collectedThatDay: Math.round(collectedThatDay), paymentsThatDay,
            pctCollected: expected > 0 ? round1((collected / expected) * 100) : null,
            pctOfDue: due > 0 ? round1((dueCollected / due) * 100) : null,
        });
    }

    // Each class on the last day of the range.
    const classes = new Map<string, { className: string; students: number; notFullyPaid: number; behind: number; expected: number; collected: number; due: number }>();
    for (const s of students) {
        if (s.enrolledFrom > to) continue;
        const c = classes.get(s.classKey) ?? { className: s.className, students: 0, notFullyPaid: 0, behind: 0, expected: 0, collected: 0, due: 0 };
        const paid = paidOn(s, to);
        const owedDue = dueOn(s, to);
        c.students++;
        c.expected += s.expected;
        c.collected += Math.min(paid, s.expected);
        c.due += owedDue;
        if (s.expected - paid > 0.5) c.notFullyPaid++;
        if (owedDue - paid > 0.5) c.behind++;
        classes.set(s.classKey, c);
    }
    const byClass = Array.from(classes.values())
        .map((c) => ({
            ...c,
            expected: Math.round(c.expected),
            collected: Math.round(c.collected),
            outstanding: Math.round(c.expected - c.collected),
            pctCollected: c.expected > 0 ? round1((c.collected / c.expected) * 100) : null,
        }))
        .sort((a, b) => a.className.localeCompare(b.className, undefined, { numeric: true }));

    return {
        academicYearId: year.id,
        academicYearName: year.name,
        from,
        to,
        // Every installment due date of the year (inRange: falls inside the chart).
        installmentDueDates: terms
            .map((t, i) => ({ number: i + 1, termName: t.name, date: deadlines[i], inRange: !!deadlines[i] && deadlines[i]! >= from && deadlines[i]! <= to }))
            .filter((d) => d.date),
        days,
        byClass,
    };
}
