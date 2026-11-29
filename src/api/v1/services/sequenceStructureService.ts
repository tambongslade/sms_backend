// Examination structure: when teachers may submit marks for a sequence, and how a
// sequence mark is made.
//
// Submission window: a sequence takes marks only while it is OPEN, and only between
// submission_opens_at and submission_deadline (each optional). Only one sequence of an
// academic year can be OPEN at a time: opening one closes the others.
//
// Assessment schemes: for a group of classes a sequence can be made of N continuous
// assessments (CAs) and a final exam, e.g. Form 5 / Upper Sixth: 3 CAs worth 40% together
// and a final exam worth 60%. Every part is marked out of 20; the sequence mark (out of 20,
// stored in Mark so report cards are unchanged) is
//     average(CAs) * ca_weight / 100 + exam * exam_weight / 100
// once all the parts are in. Classes in no scheme sit one exam, as before.

import prisma from '../../../config/db';

export const EXAM_COMPONENT = 'EXAM';
export const MAX_CAS = 10;

export class StructureError extends Error {
    constructor(public status: number, message: string) {
        super(message);
    }
}

export interface Scheme {
    id: number;
    exam_sequence_id: number;
    name: string | null;
    ca_count: number;
    ca_weight: number;
    exam_weight: number;
    class_ids: number[];
}

// ---------------------------------------------------------------- window

const fmt = (d: Date) =>
    new Date(d).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Douala' });

/** Can teachers submit marks for this sequence right now, and if not, why. */
export function submissionWindow(sequence: { status: string; submission_opens_at?: Date | null; submission_deadline?: Date | null }, now = new Date()) {
    if (sequence.status !== 'OPEN') {
        return { is_open: false, closed_reason: 'Mark submission is closed for this exam sequence.' };
    }
    if (sequence.submission_opens_at && now < new Date(sequence.submission_opens_at)) {
        return { is_open: false, closed_reason: `Mark submission opens on ${fmt(sequence.submission_opens_at)}.` };
    }
    if (sequence.submission_deadline && now > new Date(sequence.submission_deadline)) {
        return { is_open: false, closed_reason: `Mark submission closed on ${fmt(sequence.submission_deadline)}.` };
    }
    return { is_open: true, closed_reason: null as string | null };
}

/** Set (or clear, with null) when teachers may submit marks. */
export async function setSubmissionWindow(sequenceId: number, opensAt: Date | null, closesAt: Date | null) {
    if (opensAt && closesAt && opensAt >= closesAt) {
        throw new StructureError(400, 'The closing date and time must be after the opening date and time.');
    }
    const sequence = await prisma.examSequence.findUnique({ where: { id: sequenceId } });
    if (!sequence) throw new StructureError(404, 'Exam sequence not found.');
    return prisma.examSequence.update({
        where: { id: sequenceId },
        data: { submission_opens_at: opensAt, submission_deadline: closesAt },
    });
}

/**
 * The sequence to leave open when `sequenceId` is opened: every other OPEN sequence of the
 * same academic year is closed. Returns the sequences that were closed.
 */
export async function closeOtherOpenSequences(sequenceId: number) {
    const sequence = await prisma.examSequence.findUnique({ where: { id: sequenceId }, select: { academic_year_id: true } });
    if (!sequence) return [];
    const others = await prisma.examSequence.findMany({
        where: { academic_year_id: sequence.academic_year_id, status: 'OPEN', id: { not: sequenceId } },
        select: { id: true, sequence_number: true },
    });
    // One by one (not updateMany) so each change is stamped for the server sync.
    for (const o of others) await prisma.examSequence.update({ where: { id: o.id }, data: { status: 'CLOSED' } });
    return others;
}

// ---------------------------------------------------------------- schemes

export async function listSchemes(sequenceId: number): Promise<Scheme[]> {
    const rows = await prisma.sequenceAssessmentScheme.findMany({
        where: { exam_sequence_id: sequenceId, removed: false },
        orderBy: { id: 'asc' },
    });
    return rows.map((r) => ({
        id: r.id, exam_sequence_id: r.exam_sequence_id, name: r.name,
        ca_count: r.ca_count, ca_weight: r.ca_weight, exam_weight: r.exam_weight, class_ids: r.class_ids,
    }));
}

/** The scheme a class follows in a sequence, or null (one exam). */
export async function schemeForClass(sequenceId: number, classId: number | null | undefined): Promise<Scheme | null> {
    if (!classId) return null;
    const schemes = await listSchemes(sequenceId);
    return schemes.find((s) => s.class_ids.includes(classId) && s.ca_count > 0) ?? null;
}

/** CA1..CAn then EXAM. */
export const componentKeys = (scheme: Pick<Scheme, 'ca_count'>) => [
    ...Array.from({ length: scheme.ca_count }, (_, i) => `CA${i + 1}`),
    EXAM_COMPONENT,
];

/** The sequence mark from its parts, or null until every part has a score. */
export function sequenceMark(scheme: Pick<Scheme, 'ca_count' | 'ca_weight' | 'exam_weight'>, parts: Record<string, number | null | undefined>): number | null {
    const cas = Array.from({ length: scheme.ca_count }, (_, i) => parts[`CA${i + 1}`]);
    const exam = parts[EXAM_COMPONENT];
    if (exam == null || cas.some((c) => c == null)) return null;
    const caAvg = scheme.ca_count > 0 ? (cas as number[]).reduce((a, b) => a + b, 0) / scheme.ca_count : 0;
    const mark = scheme.ca_count > 0 ? (caAvg * scheme.ca_weight + exam * scheme.exam_weight) / 100 : exam;
    return Math.round(mark * 100) / 100;
}

export interface SchemeInput {
    id?: number;
    name?: string | null;
    ca_count: number;
    ca_weight: number;
    exam_weight: number;
    class_ids: number[];
}

/**
 * Replace a sequence's schemes with `input`. Kept rows are updated, new ones created and the
 * rest marked removed. A class may be in one scheme only. Refused once CA / exam marks exist
 * for a class whose scheme would change shape (so no entered mark is lost).
 */
export async function saveSchemes(sequenceId: number, input: SchemeInput[]): Promise<Scheme[]> {
    const sequence = await prisma.examSequence.findUnique({ where: { id: sequenceId }, select: { id: true, academic_year_id: true } });
    if (!sequence) throw new StructureError(404, 'Exam sequence not found.');
    if (!Array.isArray(input)) throw new StructureError(400, 'schemes must be a list');

    const seen = new Map<number, number>();
    const clean = input.map((s, i) => {
        const ca_count = Number(s.ca_count);
        if (!Number.isInteger(ca_count) || ca_count < 0 || ca_count > MAX_CAS) {
            throw new StructureError(400, `Group ${i + 1}: the number of CAs must be between 0 and ${MAX_CAS}.`);
        }
        let ca_weight = ca_count > 0 ? Number(s.ca_weight) : 0;
        let exam_weight = ca_count > 0 ? Number(s.exam_weight) : 100;
        if (![ca_weight, exam_weight].every((w) => Number.isFinite(w) && w >= 0 && w <= 100)) {
            throw new StructureError(400, `Group ${i + 1}: percentages must be between 0 and 100.`);
        }
        if (Math.abs(ca_weight + exam_weight - 100) > 0.001) {
            throw new StructureError(400, `Group ${i + 1}: the CAs and the final exam must add up to 100% (now ${ca_weight + exam_weight}%).`);
        }
        ca_weight = Math.round(ca_weight * 100) / 100;
        exam_weight = Math.round(exam_weight * 100) / 100;
        const class_ids = Array.from(new Set((s.class_ids || []).map(Number).filter((n) => Number.isInteger(n) && n > 0)));
        if (class_ids.length === 0) throw new StructureError(400, `Group ${i + 1}: choose at least one class.`);
        for (const c of class_ids) {
            if (seen.has(c)) throw new StructureError(400, `A class can follow only one setup per sequence (groups ${seen.get(c)! + 1} and ${i + 1} share a class).`);
            seen.set(c, i);
        }
        return { id: s.id ? Number(s.id) : undefined, name: s.name?.toString().trim() || null, ca_count, ca_weight, exam_weight, class_ids };
    });

    const existing = await prisma.sequenceAssessmentScheme.findMany({ where: { exam_sequence_id: sequenceId, removed: false } });
    const shapeOf = (classId: number, list: { ca_count: number; class_ids: number[] }[]) =>
        list.find((s) => s.class_ids.includes(classId) && s.ca_count > 0)?.ca_count ?? 0;

    // Classes whose number of CAs changes: refuse if they already have CA / exam marks.
    const allClassIds = new Set([...existing.flatMap((s) => s.class_ids), ...clean.flatMap((s) => s.class_ids)]);
    const changed = [...allClassIds].filter((c) => shapeOf(c, existing) !== shapeOf(c, clean));
    if (changed.length) {
        const withParts = await prisma.markComponent.findFirst({
            where: { exam_sequence_id: sequenceId, score: { not: null }, sub_class_subject: { sub_class: { class_id: { in: changed } } } },
            select: { sub_class_subject: { select: { sub_class: { select: { class: { select: { name: true } } } } } } },
        });
        if (withParts) {
            throw new StructureError(
                409,
                `CA / exam marks have already been entered for ${withParts.sub_class_subject.sub_class.class.name} in this sequence, so its number of CAs cannot change now.`
            );
        }
    }

    await prisma.$transaction(async (tx) => {
        const keep = new Set<number>();
        for (const s of clean) {
            const data = { name: s.name, ca_count: s.ca_count, ca_weight: s.ca_weight, exam_weight: s.exam_weight, class_ids: s.class_ids };
            if (s.id && existing.some((e) => e.id === s.id)) {
                await tx.sequenceAssessmentScheme.update({ where: { id: s.id }, data });
                keep.add(s.id);
            } else {
                const created = await tx.sequenceAssessmentScheme.create({ data: { ...data, exam_sequence_id: sequenceId } });
                keep.add(created.id);
            }
        }
        for (const e of existing) {
            if (!keep.has(e.id)) await tx.sequenceAssessmentScheme.update({ where: { id: e.id }, data: { removed: true } });
        }
    });

    // Weights may have changed: work the complete sequence marks out again.
    await recomputeSequenceMarks(sequenceId);
    return listSchemes(sequenceId);
}

/**
 * Work out the sequence marks (Mark) from the CA / exam marks of every class with a scheme
 * in this sequence. A complete set gives a mark; an incomplete one gives none.
 */
export async function recomputeSequenceMarks(sequenceId: number, onlySubClassSubjectId?: number) {
    const schemes = await listSchemes(sequenceId);
    const parts = await prisma.markComponent.findMany({
        where: { exam_sequence_id: sequenceId, ...(onlySubClassSubjectId ? { sub_class_subject_id: onlySubClassSubjectId } : {}) },
        select: {
            enrollment_id: true, sub_class_subject_id: true, component: true, score: true, teacher_id: true,
            sub_class_subject: { select: { sub_class: { select: { class_id: true } } } },
        },
    });
    const groups = new Map<string, { enrollment_id: number; ssid: number; class_id: number; teacher_id: number; parts: Record<string, number | null> }>();
    for (const p of parts) {
        const key = `${p.enrollment_id}|${p.sub_class_subject_id}`;
        const g = groups.get(key) ?? { enrollment_id: p.enrollment_id, ssid: p.sub_class_subject_id, class_id: p.sub_class_subject.sub_class.class_id, teacher_id: p.teacher_id, parts: {} };
        g.parts[p.component] = p.score;
        g.teacher_id = p.teacher_id;
        groups.set(key, g);
    }
    for (const g of groups.values()) {
        const scheme = schemes.find((s) => s.class_ids.includes(g.class_id) && s.ca_count > 0);
        if (!scheme) continue; // the class sits one exam: its mark is entered directly
        const mark = sequenceMark(scheme, g.parts);
        const key = { exam_sequence_id: sequenceId, enrollment_id: g.enrollment_id, sub_class_subject_id: g.ssid };
        if (mark == null) {
            await prisma.mark.deleteMany({ where: key });
        } else {
            await prisma.mark.upsert({
                where: { exam_sequence_id_enrollment_id_sub_class_subject_id: key },
                update: { score: mark },
                create: { ...key, score: mark, teacher_id: g.teacher_id },
            });
        }
    }
}
