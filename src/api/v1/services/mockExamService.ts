// Mock exams: a trial GCE written by the examination classes (Form 5 / Upper Sixth),
// separate from the sequences. Subject teachers enter marks out of 20 while the mock is
// open (and inside its submission window); results are GCE grades -- O Level for Form 5,
// A Level for Upper Sixth -- and each student's rank in class (by GCE points, then by
// average mark). Points are used only to rank; the printed result shows grades and rank.

import prisma, { Prisma } from '../../../config/db';
import { submissionWindow } from './sequenceStructureService';

export class MockError extends Error {
    constructor(public status: number, message: string, public details?: any) {
        super(message);
    }
}

export const MIN_SCORE = 0;
export const MAX_SCORE = 20;

export type Level = 'O' | 'A';
export interface GradeBand { grade: string; min: number; points: number; pass: boolean }
export type GradeScale = Record<Level, GradeBand[]>;

/** Default GCE boundaries, as marks out of 20 (O Level: A 70%, B 60%, C 50%, D 40%, E 30%). */
export const DEFAULT_SCALE: GradeScale = {
    O: [
        { grade: 'A', min: 14, points: 3, pass: true },
        { grade: 'B', min: 12, points: 2, pass: true },
        { grade: 'C', min: 10, points: 1, pass: true },
        { grade: 'D', min: 8, points: 0, pass: false },
        { grade: 'E', min: 6, points: 0, pass: false },
        { grade: 'U', min: 0, points: 0, pass: false },
    ],
    A: [
        { grade: 'A', min: 16, points: 5, pass: true },
        { grade: 'B', min: 14, points: 4, pass: true },
        { grade: 'C', min: 12, points: 3, pass: true },
        { grade: 'D', min: 10, points: 2, pass: true },
        { grade: 'E', min: 8, points: 1, pass: true },
        { grade: 'O', min: 6, points: 0, pass: false },
        { grade: 'F', min: 0, points: 0, pass: false },
    ],
};

/** Upper Sixth sits the A Level; every other mock class (Form 5) the O Level. */
export const levelOf = (className: string): Level => (/\bsix(th)?\b/i.test(className) ? 'A' : 'O');

/** The usual mock classes: Form 5 and Upper Sixth. */
export const isExamClass = (className: string) =>
    /^\s*(form\s*(5|five)|upper\s*six(th)?)\b/i.test(className);

export function scaleOf(mock: { grade_scale: any }): GradeScale {
    const s = mock.grade_scale as GradeScale | null;
    const ok = (bands: any) => Array.isArray(bands) && bands.length > 0 && bands.every((b) => b && typeof b.grade === 'string' && Number.isFinite(Number(b.min)));
    return {
        O: s && ok(s.O) ? s.O : DEFAULT_SCALE.O,
        A: s && ok(s.A) ? s.A : DEFAULT_SCALE.A,
    };
}

export function gradeFor(score: number | null | undefined, bands: GradeBand[]): GradeBand | null {
    if (score === null || score === undefined) return null;
    const sorted = [...bands].sort((a, b) => b.min - a.min);
    return sorted.find((b) => score >= b.min) ?? sorted[sorted.length - 1];
}

function cleanScale(input: any): GradeScale | null {
    if (input === null || input === undefined) return null;
    const out: any = {};
    for (const level of ['O', 'A'] as Level[]) {
        // The request case conversion turns the key "O" into "_o": accept every spelling.
        const bands = input[level] ?? input[`_${level.toLowerCase()}`] ?? input[level.toLowerCase()];
        if (!Array.isArray(bands) || bands.length === 0) throw new MockError(400, `Give the ${level} Level grades.`);
        const clean = bands.map((b: any) => {
            const grade = String(b?.grade ?? '').trim().toUpperCase().slice(0, 3);
            const min = Number(b?.min);
            const points = Number(b?.points ?? 0);
            if (!grade || !Number.isFinite(min) || min < MIN_SCORE || min > MAX_SCORE || !Number.isFinite(points) || points < 0) {
                throw new MockError(400, `${level} Level: each grade needs a name, a lowest mark between 0 and 20 and points of 0 or more.`);
            }
            return { grade, min, points, pass: !!b?.pass };
        });
        const mins = clean.map((b: GradeBand) => b.min);
        if (new Set(mins).size !== mins.length) throw new MockError(400, `${level} Level: two grades have the same lowest mark.`);
        if (!mins.includes(0)) throw new MockError(400, `${level} Level: the lowest grade must start at 0.`);
        out[level] = clean.sort((a: GradeBand, b: GradeBand) => b.min - a.min);
    }
    return out as GradeScale;
}

// ---------------------------------------------------------------- mocks

const mockSelect = {
    id: true, name: true, academic_year_id: true, status: true, submission_opens_at: true, submission_deadline: true,
    class_ids: true, grade_scale: true, created_at: true,
} as const;

function present(m: any, classNames: Map<number, string>) {
    return {
        ...m,
        grade_scale: scaleOf(m),
        uses_default_scale: !m.grade_scale,
        classes: (m.class_ids as number[]).map((id) => ({ id, name: classNames.get(id) ?? `#${id}` })),
        window: submissionWindow({ status: m.status, submission_opens_at: m.submission_opens_at, submission_deadline: m.submission_deadline }),
    };
}

async function classNameMap() {
    const classes = await prisma.class.findMany({ select: { id: true, name: true } });
    return new Map(classes.map((c) => [c.id, c.name]));
}

export async function listMocks(academicYearId: number) {
    const [mocks, names] = await Promise.all([
        prisma.mockExam.findMany({ where: { academic_year_id: academicYearId, removed: false }, select: mockSelect, orderBy: { created_at: 'asc' } }),
        classNameMap(),
    ]);
    return mocks.map((m) => present(m, names));
}

export async function getMock(id: number) {
    const m = await prisma.mockExam.findFirst({ where: { id, removed: false }, select: mockSelect });
    if (!m) throw new MockError(404, 'Mock exam not found.');
    return present(m, await classNameMap());
}

/** The examination classes (Form 5, Upper Sixth) of the school: the default for a new mock. */
export async function defaultClassIds() {
    const classes = await prisma.class.findMany({ select: { id: true, name: true } });
    return classes.filter((c) => isExamClass(c.name)).map((c) => c.id);
}

export interface MockInput {
    name?: string;
    academic_year_id?: number;
    status?: string;
    submission_opens_at?: string | null;
    submission_deadline?: string | null;
    class_ids?: number[];
    grade_scale?: any;
}

const parseDate = (v: any): Date | null | undefined => {
    if (v === undefined) return undefined;
    if (v === null || v === '') return null;
    const d = new Date(v);
    if (isNaN(d.getTime())) throw new MockError(400, 'Invalid date.');
    return d;
};

export async function saveMock(id: number | null, input: MockInput, userId: number) {
    const data: any = {};
    if (input.name !== undefined) {
        const name = String(input.name).trim();
        if (!name) throw new MockError(400, 'Give the mock exam a name (e.g. Mock 1).');
        data.name = name.slice(0, 80);
    }
    if (input.status !== undefined) {
        if (!['OPEN', 'CLOSED'].includes(input.status)) throw new MockError(400, 'Status must be OPEN or CLOSED.');
        data.status = input.status;
    }
    const opens = parseDate(input.submission_opens_at);
    const closes = parseDate(input.submission_deadline);
    if (opens !== undefined) data.submission_opens_at = opens;
    if (closes !== undefined) data.submission_deadline = closes;
    if (input.class_ids !== undefined) {
        const ids = Array.from(new Set((input.class_ids || []).map(Number).filter((n) => Number.isInteger(n) && n > 0)));
        if (ids.length === 0) throw new MockError(400, 'Choose at least one class.');
        data.class_ids = ids;
    }
    // null = back to the default GCE boundaries.
    if (input.grade_scale !== undefined) data.grade_scale = input.grade_scale === null ? Prisma.DbNull : cleanScale(input.grade_scale);

    if (id === null) {
        const yearId = Number(input.academic_year_id);
        if (!Number.isInteger(yearId)) throw new MockError(400, 'academicYearId is required.');
        if (!data.name) throw new MockError(400, 'Give the mock exam a name (e.g. Mock 1).');
        if (!data.class_ids) data.class_ids = await defaultClassIds();
        if (!data.class_ids.length) throw new MockError(400, 'Choose the classes that sit this mock.');
        const created = await prisma.mockExam.create({
            data: { ...data, academic_year_id: yearId, created_by_id: userId },
        });
        id = created.id;
    } else {
        const existing = await prisma.mockExam.findFirst({ where: { id, removed: false } });
        if (!existing) throw new MockError(404, 'Mock exam not found.');
        const o = data.submission_opens_at !== undefined ? data.submission_opens_at : existing.submission_opens_at;
        const c = data.submission_deadline !== undefined ? data.submission_deadline : existing.submission_deadline;
        if (o && c && o >= c) throw new MockError(400, 'The closing date and time must be after the opening date and time.');
        await prisma.mockExam.update({ where: { id }, data });
    }
    return getMock(id!);
}

export async function removeMock(id: number) {
    const existing = await prisma.mockExam.findFirst({ where: { id, removed: false } });
    if (!existing) throw new MockError(404, 'Mock exam not found.');
    await prisma.mockExam.update({ where: { id }, data: { removed: true } });
}

// ---------------------------------------------------------------- mark sheet

async function sheetContext(mockId: number, subClassId: number, subjectId: number) {
    const mock = await prisma.mockExam.findFirst({ where: { id: mockId, removed: false } });
    if (!mock) throw new MockError(404, 'Mock exam not found.');
    const ss = await prisma.subClassSubject.findUnique({
        where: { sub_class_id_subject_id: { sub_class_id: subClassId, subject_id: subjectId } },
        include: { subject: { select: { id: true, name: true } }, sub_class: { include: { class: { select: { id: true, name: true } } } } },
    });
    if (!ss) throw new MockError(404, 'This subject is not taught in the selected class.');
    if (!mock.class_ids.includes(ss.sub_class.class.id)) throw new MockError(400, `${ss.sub_class.name} does not sit ${mock.name}.`);
    return { mock, ss };
}

export async function getSheet(mockId: number, subClassId: number, subjectId: number, isAdmin: boolean) {
    const { mock, ss } = await sheetContext(mockId, subClassId, subjectId);
    const enrollments = await prisma.enrollment.findMany({
        where: { sub_class_id: subClassId, academic_year_id: mock.academic_year_id, student: { status: { not: 'WITHDRAWN' } } },
        select: { id: true, student: { select: { id: true, name: true, matricule: true } } },
    });
    const marks = enrollments.length
        ? await prisma.mockMark.findMany({
            where: { mock_exam_id: mockId, sub_class_subject_id: ss.id, enrollment_id: { in: enrollments.map((e) => e.id) } },
            select: { enrollment_id: true, score: true, updated_at: true },
        })
        : [];
    const byEnrollment = new Map(marks.map((m) => [m.enrollment_id, m]));
    const bands = scaleOf(mock)[levelOf(ss.sub_class.class.name)];
    const students = enrollments
        .map((e) => {
            const m = byEnrollment.get(e.id);
            const score = m?.score ?? null;
            return {
                student_id: e.student.id,
                enrollment_id: e.id,
                name: e.student.name,
                matricule: e.student.matricule,
                score,
                grade: gradeFor(score, bands)?.grade ?? null,
                // A mark a teacher has submitted is locked; admins can still correct it.
                locked: !isAdmin && score !== null,
            };
        })
        .sort((a, b) => a.name.localeCompare(b.name));
    const window = submissionWindow(mock);
    return {
        mock: { id: mock.id, name: mock.name, status: mock.status, submission_opens_at: mock.submission_opens_at, submission_deadline: mock.submission_deadline, is_open: window.is_open, closed_reason: window.closed_reason },
        sub_class: { id: ss.sub_class.id, name: ss.sub_class.name, class_name: ss.sub_class.class.name },
        subject: ss.subject,
        level: levelOf(ss.sub_class.class.name),
        grades: bands,
        min_score: MIN_SCORE,
        max_score: MAX_SCORE,
        total_students: students.length,
        marked_count: students.filter((s) => s.score !== null).length,
        students,
    };
}

export async function saveSheet(p: {
    mock_id: number; sub_class_id: number; subject_id: number; teacher_id: number; is_admin: boolean;
    marks: { student_id: number; score: number | null }[];
}) {
    const { mock, ss } = await sheetContext(p.mock_id, p.sub_class_id, p.subject_id);
    const window = submissionWindow(mock);
    if (!window.is_open && !p.is_admin) throw new MockError(403, window.closed_reason!.replace('this exam sequence', 'this mock exam'));
    if (!Array.isArray(p.marks) || p.marks.length === 0) throw new MockError(400, 'marks must be a non-empty array');

    const invalid: any[] = [];
    const seen = new Set<number>();
    for (const row of p.marks) {
        const sid = Number(row?.student_id);
        if (!Number.isInteger(sid) || seen.has(sid)) { invalid.push({ student_id: row?.student_id, reason: 'Invalid or duplicate student' }); continue; }
        seen.add(sid);
        if (row.score === null || row.score === undefined) continue;
        const score = Number(row.score);
        if (typeof row.score === 'boolean' || !Number.isFinite(score) || score < MIN_SCORE || score > MAX_SCORE) {
            invalid.push({ student_id: sid, score: row.score, reason: `Mark must be between ${MIN_SCORE} and ${MAX_SCORE}` });
        }
    }
    if (invalid.length) throw new MockError(400, `${invalid.length} mark(s) are invalid. Marks must be between ${MIN_SCORE} and ${MAX_SCORE}.`, invalid);

    const enrollments = await prisma.enrollment.findMany({
        where: { student_id: { in: [...seen] }, sub_class_id: p.sub_class_id, academic_year_id: mock.academic_year_id },
        select: { id: true, student_id: true },
    });
    const enrollmentOf = new Map(enrollments.map((e) => [e.student_id, e.id]));
    const missing = [...seen].filter((s) => !enrollmentOf.has(s));
    if (missing.length) throw new MockError(400, `${missing.length} student(s) are not enrolled in this class`, missing);

    const existing = await prisma.mockMark.findMany({
        where: { mock_exam_id: p.mock_id, sub_class_subject_id: ss.id, enrollment_id: { in: [...enrollmentOf.values()] } },
        select: { enrollment_id: true, score: true },
    });
    const before = new Map(existing.map((m) => [m.enrollment_id, m.score]));
    if (!p.is_admin) {
        const locked = p.marks.filter((r) => {
            const prev = before.get(enrollmentOf.get(Number(r.student_id))!);
            const next = r.score === null || r.score === undefined ? null : Number(r.score);
            return prev !== undefined && prev !== null && prev !== next;
        });
        if (locked.length) throw new MockError(403, `${locked.length} mark(s) have already been submitted and can no longer be changed. Ask an administrator to correct them.`);
    }

    const ops: any[] = [];
    let saved = 0;
    for (const r of p.marks) {
        const enrollment_id = enrollmentOf.get(Number(r.student_id))!;
        const score = r.score === null || r.score === undefined ? null : Number(r.score);
        if (before.get(enrollment_id) === score || (score === null && !before.has(enrollment_id))) continue;
        const key = { mock_exam_id: p.mock_id, enrollment_id, sub_class_subject_id: ss.id };
        // A cleared mark keeps its row with no score (the server sync does not carry deletions).
        ops.push(prisma.mockMark.upsert({
            where: { mock_exam_id_enrollment_id_sub_class_subject_id: key },
            update: { score, teacher_id: p.teacher_id },
            create: { ...key, score, teacher_id: p.teacher_id },
        }));
        saved++;
    }
    if (ops.length) await prisma.$transaction(ops);
    return { saved_count: saved, sheet: await getSheet(p.mock_id, p.sub_class_id, p.subject_id, p.is_admin) };
}

// ---------------------------------------------------------------- results

export async function getResults(mockId: number, subClassId: number) {
    const mock = await prisma.mockExam.findFirst({ where: { id: mockId, removed: false } });
    if (!mock) throw new MockError(404, 'Mock exam not found.');
    const subClass = await prisma.subClass.findUnique({
        where: { id: subClassId },
        include: { class: { select: { id: true, name: true } }, class_master: { select: { name: true } } },
    });
    if (!subClass) throw new MockError(404, 'Class not found.');
    if (!mock.class_ids.includes(subClass.class.id)) throw new MockError(400, `${subClass.name} does not sit ${mock.name}.`);
    const level = levelOf(subClass.class.name);
    const bands = scaleOf(mock)[level];

    const [subjects, enrollments, year] = await Promise.all([
        prisma.subClassSubject.findMany({
            where: { sub_class_id: subClassId },
            include: { subject: { select: { id: true, name: true, category: true } } },
        }),
        prisma.enrollment.findMany({
            where: { sub_class_id: subClassId, academic_year_id: mock.academic_year_id, student: { status: { not: 'WITHDRAWN' } } },
            select: { id: true, photo: true, student: { select: { id: true, name: true, matricule: true, gender: true, date_of_birth: true } } },
        }),
        prisma.academicYear.findUnique({ where: { id: mock.academic_year_id }, select: { name: true } }),
    ]);
    const marks = await prisma.mockMark.findMany({
        where: { mock_exam_id: mockId, sub_class_subject_id: { in: subjects.map((s) => s.id) }, enrollment_id: { in: enrollments.map((e) => e.id) }, score: { not: null } },
        select: { enrollment_id: true, sub_class_subject_id: true, score: true },
    });
    const markOf = new Map(marks.map((m) => [`${m.enrollment_id}|${m.sub_class_subject_id}`, m.score as number]));
    // Only subjects with at least one mark appear on the results.
    const sat = subjects
        .filter((s) => marks.some((m) => m.sub_class_subject_id === s.id))
        .sort((a, b) => a.subject.name.localeCompare(b.subject.name));

    const students = enrollments.map((e) => {
        const rows = sat.map((s) => {
            const score = markOf.get(`${e.id}|${s.id}`) ?? null;
            const g = gradeFor(score, bands);
            return { sub_class_subject_id: s.id, subject: s.subject.name, score, grade: g?.grade ?? null, points: g?.points ?? 0, pass: !!g?.pass };
        });
        const written = rows.filter((r) => r.score !== null);
        return {
            student_id: e.student.id,
            name: e.student.name,
            matricule: e.student.matricule,
            gender: e.student.gender,
            date_of_birth: e.student.date_of_birth,
            photo: e.photo,
            subjects: rows,
            papers_written: written.length,
            papers_passed: written.filter((r) => r.pass).length,
            points: written.reduce((a, r) => a + r.points, 0),
            average: written.length ? Math.round((written.reduce((a, r) => a + (r.score as number), 0) / written.length) * 100) / 100 : null,
            rank: null as number | null,
        };
    });
    // Rank: GCE points, then papers passed, then average mark. Students with no paper are unranked.
    const ranked = students
        .filter((s) => s.papers_written > 0)
        .sort((a, b) => b.points - a.points || b.papers_passed - a.papers_passed || (b.average ?? 0) - (a.average ?? 0));
    ranked.forEach((s, i) => {
        const prev = ranked[i - 1];
        s.rank = prev && prev.points === s.points && prev.papers_passed === s.papers_passed && prev.average === s.average ? prev.rank : i + 1;
    });

    // Grade count per subject (for the class summary).
    const distribution = sat.map((s) => {
        const counts: Record<string, number> = Object.fromEntries(bands.map((b) => [b.grade, 0]));
        for (const st of students) {
            const r = st.subjects.find((x) => x.sub_class_subject_id === s.id);
            if (r?.grade) counts[r.grade] = (counts[r.grade] ?? 0) + 1;
        }
        const written = students.filter((st) => st.subjects.find((x) => x.sub_class_subject_id === s.id)?.score !== null).length;
        const passed = students.filter((st) => st.subjects.find((x) => x.sub_class_subject_id === s.id)?.pass).length;
        return { subject: s.subject.name, counts, written, passed, pass_rate: written ? Math.round((passed / written) * 1000) / 10 : null };
    });

    return {
        mock: { id: mock.id, name: mock.name },
        academic_year: year?.name ?? '',
        sub_class: { id: subClass.id, name: subClass.name, class_name: subClass.class.name, class_master: subClass.class_master?.name ?? null },
        level,
        level_label: level === 'A' ? 'Advanced Level' : 'Ordinary Level',
        grades: bands,
        subjects: sat.map((s) => s.subject.name),
        students: students.sort((a, b) => (a.rank ?? 1e9) - (b.rank ?? 1e9) || a.name.localeCompare(b.name)),
        ranked: ranked.length,
        distribution,
    };
}

// ---------------------------------------------------------------- printed results

import fs from 'fs';
import path from 'path';
import ejs from 'ejs';
import * as PuppeteerManager from '../../../utils/puppeteerManager';
import { SCHOOL, schoolLogo, studentPhoto } from './reportCardService';
import { ordinal } from './resultsService';

/**
 * Result slips (one page per student: each subject's grade and the rank in class) and,
 * for a whole class, a summary page (grade counts and pass rate per subject, order of merit).
 */
export async function resultsPdf(mockId: number, subClassId: number, studentId?: number): Promise<{ buffer: Buffer; filename: string }> {
    const r = await getResults(mockId, subClassId);
    const withMarks = r.students.filter((s) => s.papers_written > 0);
    if (withMarks.length === 0) throw new MockError(409, `No mock marks have been entered for ${r.sub_class.name} yet.`);
    const chosen = studentId !== undefined ? r.students.filter((s) => s.student_id === studentId) : withMarks;
    if (chosen.length === 0) throw new MockError(404, 'This student is not in the class.');

    const rankLabel = (rank: number | null) => (rank === null ? 'NC' : ordinal(rank));
    const view = {
        mockName: r.mock.name,
        academicYear: r.academic_year,
        levelLabel: r.level_label,
        className: r.sub_class.name,
        classMaster: r.sub_class.class_master,
        enrolled: r.students.length,
        ranked: r.ranked,
        grades: r.grades,
        gradeLegend: r.grades.map((g) => `${g.grade} ${g.min}+${g.pass ? '' : ' (fail)'}`).join(' · '),
        subjects: r.subjects,
        distribution: r.distribution,
        students: r.students.map((s) => ({ ...s, rankLabel: rankLabel(s.rank) })),
    };
    const slips = chosen.map((s) => ({
        ...s,
        rankLabel: rankLabel(s.rank),
        dateOfBirth: s.date_of_birth ? new Date(s.date_of_birth).toLocaleDateString('en-GB') : '',
        photo: studentPhoto(s.photo ?? null),
    }));
    const template = fs.readFileSync(path.join(process.cwd(), 'src/view/mock-results-template.ejs'), 'utf-8');
    const html = ejs.render(template, {
        documentTitle: `${r.mock.name} - ${r.sub_class.name}`,
        school: { ...SCHOOL, logo: schoolLogo() },
        r: view,
        slips,
        summary: studentId === undefined,
        generatedAt: new Date().toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }),
    });
    const page = await PuppeteerManager.newPage();
    try {
        await page.setContent(html, { waitUntil: 'networkidle0' });
        const pdf = await page.pdf({ format: 'A4', printBackground: true, preferCSSPageSize: true });
        const who = studentId !== undefined ? chosen[0].matricule || String(studentId) : r.sub_class.name;
        return {
            buffer: Buffer.isBuffer(pdf) ? pdf : Buffer.from(pdf),
            filename: `${r.mock.name}_${who}`.replace(/[^\w-]+/g, '_') + '.pdf',
        };
    } finally {
        try { await page.close(); } catch { /* noop */ }
    }
}
