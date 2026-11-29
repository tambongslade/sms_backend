// src/api/v1/services/markEntryService.ts
//
// Whole-class mark entry for one (exam sequence, subclass, subject).
// The teacher "Submit Marks" screen loads the full roster with any marks
// already saved, and saves every changed row in one request.
//
// Marks are keyed by enrollment (not student) and by SubClassSubject, so both
// the read and the write resolve those from the exam sequence's academic year.

import prisma from '../../../config/db';
import { calculateAndSaveStudentAverages } from './studentAverageService';
import { componentKeys, recomputeSequenceMarks, schemeForClass, submissionWindow } from './sequenceStructureService';

export const MIN_SCORE = 0;
export const MAX_SCORE = 20;

export class MarkEntryError extends Error {
    constructor(public status: number, message: string, public details?: any) {
        super(message);
    }
}

async function resolveContext(examSequenceId: number, subClassId: number, subjectId: number) {
    const sequence = await prisma.examSequence.findUnique({
        where: { id: examSequenceId },
        include: { term: { select: { id: true, name: true } } },
    });
    if (!sequence) throw new MarkEntryError(404, `Exam sequence ${examSequenceId} not found`);

    const subClassSubject = await prisma.subClassSubject.findUnique({
        where: { sub_class_id_subject_id: { sub_class_id: subClassId, subject_id: subjectId } },
        include: { subject: { select: { id: true, name: true } }, sub_class: { include: { class: { select: { id: true, name: true } } } } },
    });
    if (!subClassSubject) {
        throw new MarkEntryError(404, 'This subject is not taught in the selected class');
    }
    return { sequence, subClassSubject };
}

// Open only while the sequence is OPEN and inside its submission window (opens / closes).
const windowState = submissionWindow;

async function hasEditGrant(examSequenceId: number, subClassSubjectId: number): Promise<boolean> {
    const n = await prisma.markEditGrant.count({ where: { exam_sequence_id: examSequenceId, sub_class_subject_id: subClassSubjectId, used_at: null } });
    return n > 0;
}

/**
 * Full roster of a subclass for one exam sequence + subject, with the saved mark
 * (if any) on each row. Withdrawn students are left out. Sorted by name.
 */
export async function getEntrySheet(examSequenceId: number, subClassId: number, subjectId: number, isAdmin: boolean = false) {
    const { sequence, subClassSubject } = await resolveContext(examSequenceId, subClassId, subjectId);

    const enrollments = await prisma.enrollment.findMany({
        where: {
            sub_class_id: subClassId,
            academic_year_id: sequence.academic_year_id,
            student: { status: { not: 'WITHDRAWN' } },
        },
        select: {
            id: true,
            student: { select: { id: true, name: true, matricule: true } },
        },
    });

    const marks = enrollments.length
        ? await prisma.mark.findMany({
            where: {
                exam_sequence_id: examSequenceId,
                sub_class_subject_id: subClassSubject.id,
                enrollment_id: { in: enrollments.map(e => e.id) },
            },
            select: { id: true, enrollment_id: true, score: true, updated_at: true },
        })
        : [];
    const markByEnrollment = new Map(marks.map(m => [m.enrollment_id, m]));
    const reopened = !isAdmin && await hasEditGrant(examSequenceId, subClassSubject.id);

    // CAs + final exam for this class in this sequence (examination structure), or one exam.
    const scheme = await schemeForClass(examSequenceId, subClassSubject.sub_class.class.id);
    const keys = scheme ? componentKeys(scheme) : [];
    const parts = scheme && enrollments.length
        ? await prisma.markComponent.findMany({
            where: {
                exam_sequence_id: examSequenceId,
                sub_class_subject_id: subClassSubject.id,
                enrollment_id: { in: enrollments.map(e => e.id) },
            },
            select: { enrollment_id: true, component: true, score: true },
        })
        : [];
    const partOf = new Map(parts.map(p => [`${p.enrollment_id}|${p.component}`, p.score]));

    const students = enrollments
        .map(e => {
            const m = markByEnrollment.get(e.id);
            return {
                student_id: e.student.id,
                enrollment_id: e.id,
                name: e.student.name,
                matricule: e.student.matricule,
                mark_id: m?.id ?? null,
                // With CAs: the sequence mark worked out from the parts (null until all are in).
                score: m?.score ?? null,
                updated_at: m?.updated_at ?? null,
                // A teacher who already submitted this student's mark can no longer
                // change it; admins (who bypass per-subject assignment checks above)
                // can still correct it. With CAs, each part locks on its own.
                locked: !isAdmin && !reopened && (scheme ? false : m?.score != null),
                parts: keys.map(component => {
                    const score = partOf.get(`${e.id}|${component}`) ?? null;
                    return { component, score, locked: !isAdmin && !reopened && score != null };
                }),
            };
        })
        .sort((a, b) => a.name.localeCompare(b.name));

    const { is_open, closed_reason } = windowState(sequence);

    return {
        exam_sequence: {
            id: sequence.id,
            sequence_number: sequence.sequence_number,
            term_name: sequence.term?.name ?? null,
            academic_year_id: sequence.academic_year_id,
            status: sequence.status,
            submission_opens_at: sequence.submission_opens_at,
            submission_deadline: sequence.submission_deadline,
            is_open,
            closed_reason,
            can_edit_submitted: isAdmin || reopened,
        },
        sub_class: {
            id: subClassSubject.sub_class.id,
            name: subClassSubject.sub_class.name,
            class_name: subClassSubject.sub_class.class.name,
        },
        subject: subClassSubject.subject,
        coefficient: subClassSubject.coefficient,
        // null = one exam (enter the sequence mark). Otherwise enter each part out of 20.
        scheme: scheme
            ? { ca_count: scheme.ca_count, ca_weight: scheme.ca_weight, exam_weight: scheme.exam_weight, components: keys }
            : null,
        min_score: MIN_SCORE,
        max_score: MAX_SCORE,
        total_students: students.length,
        marked_count: students.filter(s => s.score !== null).length,
        students,
    };
}

/**
 * Save several marks for one (sequence, subclass, subject) in a single transaction.
 * `score: null` clears (deletes) a saved mark. All rows are validated before
 * anything is written: one invalid score rejects the whole request.
 */
export async function saveEntrySheet(params: {
    exam_sequence_id: number;
    sub_class_id: number;
    subject_id: number;
    teacher_id: number;
    marks: { student_id: number; score?: number | null; parts?: { component: string; score: number | null }[] }[];
    is_admin?: boolean;
}) {
    const { sequence, subClassSubject } = await resolveContext(params.exam_sequence_id, params.sub_class_id, params.subject_id);

    const { is_open, closed_reason } = windowState(sequence);
    if (!is_open) throw new MarkEntryError(403, closed_reason!);

    // This class has CAs + a final exam in this sequence: the parts are entered, not the mark.
    const scheme = await schemeForClass(params.exam_sequence_id, subClassSubject.sub_class.class.id);
    if (scheme) return saveParts(params, sequence.academic_year_id, subClassSubject.id, componentKeys(scheme));

    if (!Array.isArray(params.marks) || params.marks.length === 0) {
        throw new MarkEntryError(400, 'marks must be a non-empty array');
    }

    const invalid: { student_id: any; score: any; reason: string }[] = [];
    const seen = new Set<number>();
    for (const row of params.marks) {
        const sid = Number(row?.student_id);
        if (!Number.isInteger(sid)) {
            invalid.push({ student_id: row?.student_id, score: row?.score, reason: 'Invalid studentId' });
            continue;
        }
        if (seen.has(sid)) {
            invalid.push({ student_id: sid, score: row.score, reason: 'Duplicate studentId' });
            continue;
        }
        seen.add(sid);
        if (row.score === null || row.score === undefined) continue;
        const score = Number(row.score);
        if (typeof row.score === 'boolean' || !Number.isFinite(score) || score < MIN_SCORE || score > MAX_SCORE) {
            invalid.push({ student_id: sid, score: row.score, reason: `Mark must be between ${MIN_SCORE} and ${MAX_SCORE}` });
        }
    }
    if (invalid.length) {
        throw new MarkEntryError(400, `${invalid.length} mark(s) are invalid. Marks must be between ${MIN_SCORE} and ${MAX_SCORE}.`, invalid);
    }

    const enrollments = await prisma.enrollment.findMany({
        where: {
            student_id: { in: [...seen] },
            sub_class_id: params.sub_class_id,
            academic_year_id: sequence.academic_year_id,
        },
        select: { id: true, student_id: true },
    });
    const enrollmentByStudent = new Map(enrollments.map(e => [e.student_id, e.id]));
    const notInClass = [...seen].filter(sid => !enrollmentByStudent.has(sid));
    if (notInClass.length) {
        throw new MarkEntryError(
            400,
            `${notInClass.length} student(s) are not enrolled in this class for the exam's academic year`,
            notInClass.map(sid => ({ student_id: sid, reason: 'Not enrolled in this class' })),
        );
    }

    // Once a teacher has submitted a student's mark, it is locked: only an
    // admin (SUPER_MANAGER / PRINCIPAL / VICE_PRINCIPAL) can change it after that.
    // An unused one-time grant (see MarkEditGrant) lifts the lock for this save, then is used up.
    const grant = params.is_admin ? null : await prisma.markEditGrant.findFirst({
        where: { exam_sequence_id: params.exam_sequence_id, sub_class_subject_id: subClassSubject.id, used_at: null },
        orderBy: { id: 'asc' },
    });
    if (!params.is_admin && !grant) {
        const existingMarks = await prisma.mark.findMany({
            where: {
                exam_sequence_id: params.exam_sequence_id,
                sub_class_subject_id: subClassSubject.id,
                enrollment_id: { in: [...enrollmentByStudent.values()] },
                score: { not: null },
            },
            select: { enrollment_id: true, score: true },
        });
        const lockedScoreByEnrollment = new Map(existingMarks.map(m => [m.enrollment_id, m.score]));
        const locked: { student_id: any; score: any; reason: string }[] = [];
        for (const row of params.marks) {
            const enrollment_id = enrollmentByStudent.get(Number(row.student_id));
            if (enrollment_id === undefined || !lockedScoreByEnrollment.has(enrollment_id)) continue;
            const existingScore = lockedScoreByEnrollment.get(enrollment_id)!;
            const incoming = row.score === null || row.score === undefined ? null : Number(row.score);
            if (incoming !== existingScore) {
                locked.push({ student_id: row.student_id, score: row.score, reason: 'This mark has already been submitted and can no longer be changed. Ask an administrator to correct it.' });
            }
        }
        if (locked.length) {
            throw new MarkEntryError(403, `${locked.length} mark(s) have already been submitted and can no longer be changed.`, locked);
        }
    }

    const ops: any[] = [];
    let saved = 0;
    let cleared = 0;
    for (const row of params.marks) {
        const enrollment_id = enrollmentByStudent.get(Number(row.student_id))!;
        const key = {
            exam_sequence_id: params.exam_sequence_id,
            enrollment_id,
            sub_class_subject_id: subClassSubject.id,
        };
        if (row.score === null || row.score === undefined) {
            ops.push(prisma.mark.deleteMany({ where: key }));
            cleared++;
        } else {
            const score = Number(row.score);
            ops.push(prisma.mark.upsert({
                where: { exam_sequence_id_enrollment_id_sub_class_subject_id: key },
                update: { score, teacher_id: params.teacher_id },
                create: { ...key, score, teacher_id: params.teacher_id },
            }));
            saved++;
        }
    }
    if (grant) ops.push(prisma.markEditGrant.update({ where: { id: grant.id }, data: { used_at: new Date() } }));
    await prisma.$transaction(ops);

    // Keep the stored sequence averages/ranks (parent portal, dashboards) in step
    // with the marks. Non-fatal: the marks are saved either way.
    try {
        await calculateAndSaveStudentAverages(params.exam_sequence_id, params.sub_class_id);
    } catch (e: any) {
        console.warn(`[markEntry] averages refresh failed for sequence ${params.exam_sequence_id}, subclass ${params.sub_class_id}: ${e?.message}`);
    }

    const sheet = await getEntrySheet(params.exam_sequence_id, params.sub_class_id, params.subject_id, params.is_admin);
    return { saved_count: saved, cleared_count: cleared, sheet };
}

/**
 * Save the CA / exam marks of a class whose sequence has CAs (examination structure), then
 * work out the sequence marks. Each part is out of 20; null clears a part. A part a teacher
 * has submitted is locked like a mark (admins and one-time grants can still change it).
 */
async function saveParts(
    params: {
        exam_sequence_id: number;
        sub_class_id: number;
        subject_id: number;
        teacher_id: number;
        marks: { student_id: number; score?: number | null; parts?: { component: string; score: number | null }[] }[];
        is_admin?: boolean;
    },
    academicYearId: number,
    subClassSubjectId: number,
    keys: string[],
) {
    if (!Array.isArray(params.marks) || params.marks.length === 0) {
        throw new MarkEntryError(400, 'marks must be a non-empty array');
    }
    const invalid: { student_id: any; component?: any; score: any; reason: string }[] = [];
    const seen = new Set<number>();
    const rows: { student_id: number; component: string; score: number | null }[] = [];
    for (const row of params.marks) {
        const sid = Number(row?.student_id);
        if (!Number.isInteger(sid)) { invalid.push({ student_id: row?.student_id, score: null, reason: 'Invalid studentId' }); continue; }
        if (seen.has(sid)) { invalid.push({ student_id: sid, score: null, reason: 'Duplicate studentId' }); continue; }
        seen.add(sid);
        if (!Array.isArray(row.parts)) {
            invalid.push({ student_id: sid, score: row.score, reason: `This class has ${keys.length - 1} CA(s) and a final exam this sequence: enter each part.` });
            continue;
        }
        for (const p of row.parts) {
            const component = String(p?.component ?? '').toUpperCase();
            if (!keys.includes(component)) { invalid.push({ student_id: sid, component: p?.component, score: p?.score, reason: `Unknown part (expected ${keys.join(', ')})` }); continue; }
            if (p.score === null || p.score === undefined) { rows.push({ student_id: sid, component, score: null }); continue; }
            const score = Number(p.score);
            if (typeof p.score === 'boolean' || !Number.isFinite(score) || score < MIN_SCORE || score > MAX_SCORE) {
                invalid.push({ student_id: sid, component, score: p.score, reason: `Mark must be between ${MIN_SCORE} and ${MAX_SCORE}` });
                continue;
            }
            rows.push({ student_id: sid, component, score });
        }
    }
    if (invalid.length) {
        throw new MarkEntryError(400, `${invalid.length} mark(s) are invalid. ${invalid[0].reason}.`, invalid);
    }

    const enrollments = await prisma.enrollment.findMany({
        where: { student_id: { in: [...seen] }, sub_class_id: params.sub_class_id, academic_year_id: academicYearId },
        select: { id: true, student_id: true },
    });
    const enrollmentByStudent = new Map(enrollments.map(e => [e.student_id, e.id]));
    const notInClass = [...seen].filter(sid => !enrollmentByStudent.has(sid));
    if (notInClass.length) {
        throw new MarkEntryError(400, `${notInClass.length} student(s) are not enrolled in this class for the exam's academic year`,
            notInClass.map(sid => ({ student_id: sid, reason: 'Not enrolled in this class' })));
    }

    const existing = await prisma.markComponent.findMany({
        where: { exam_sequence_id: params.exam_sequence_id, sub_class_subject_id: subClassSubjectId, enrollment_id: { in: [...enrollmentByStudent.values()] } },
        select: { enrollment_id: true, component: true, score: true },
    });
    const existingScore = new Map(existing.map(e => [`${e.enrollment_id}|${e.component}`, e.score]));

    const grant = params.is_admin ? null : await prisma.markEditGrant.findFirst({
        where: { exam_sequence_id: params.exam_sequence_id, sub_class_subject_id: subClassSubjectId, used_at: null },
        orderBy: { id: 'asc' },
    });
    if (!params.is_admin && !grant) {
        const locked = rows.filter(r => {
            const before = existingScore.get(`${enrollmentByStudent.get(r.student_id)}|${r.component}`);
            return before != null && before !== r.score;
        });
        if (locked.length) {
            throw new MarkEntryError(403, `${locked.length} mark(s) have already been submitted and can no longer be changed.`,
                locked.map(r => ({ ...r, reason: 'This mark has already been submitted and can no longer be changed. Ask an administrator to correct it.' })));
        }
    }

    const ops: any[] = [];
    let saved = 0;
    let cleared = 0;
    for (const r of rows) {
        const enrollment_id = enrollmentByStudent.get(r.student_id)!;
        const k = `${enrollment_id}|${r.component}`;
        if (r.score === null && !existingScore.has(k)) continue; // nothing to clear
        if (existingScore.get(k) === r.score) continue; // unchanged
        const key = { exam_sequence_id: params.exam_sequence_id, enrollment_id, sub_class_subject_id: subClassSubjectId, component: r.component };
        // Cleared parts keep their row with no score (the server sync does not carry deletions).
        ops.push(prisma.markComponent.upsert({
            where: { exam_sequence_id_enrollment_id_sub_class_subject_id_component: key },
            update: { score: r.score, teacher_id: params.teacher_id },
            create: { ...key, score: r.score, teacher_id: params.teacher_id },
        }));
        if (r.score === null) cleared++;
        else saved++;
    }
    if (grant && ops.length) ops.push(prisma.markEditGrant.update({ where: { id: grant.id }, data: { used_at: new Date() } }));
    if (ops.length) await prisma.$transaction(ops);

    // The sequence marks of this class + subject from the parts.
    await recomputeSequenceMarks(params.exam_sequence_id, subClassSubjectId);
    try {
        await calculateAndSaveStudentAverages(params.exam_sequence_id, params.sub_class_id);
    } catch (e: any) {
        console.warn(`[markEntry] averages refresh failed for sequence ${params.exam_sequence_id}, subclass ${params.sub_class_id}: ${e?.message}`);
    }

    const sheet = await getEntrySheet(params.exam_sequence_id, params.sub_class_id, params.subject_id, params.is_admin);
    return { saved_count: saved, cleared_count: cleared, sheet };
}
