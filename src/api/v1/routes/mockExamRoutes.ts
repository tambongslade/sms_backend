// Mock exams (Form 5 / Upper Sixth): GCE trial exams, separate from the sequences.
//   GET    /mock-exams?academicYearId=           list (everyone signed in: teachers pick one)
//   POST   /mock-exams                           create            (admins)
//   PUT    /mock-exams/:id                       edit / open-close (admins)
//   DELETE /mock-exams/:id                       remove            (admins)
//   GET    /mock-exams/:id/sheet?subClassId=&subjectId=   mark sheet (teachers of that subject, admins)
//   POST   /mock-exams/:id/marks                 save marks
//   GET    /mock-exams/:id/results?subClassId=   grades + ranks (admins)
//   GET    /mock-exams/:id/results/pdf?subClassId=[&studentId=]  result slips (+ class summary)
//   GET    /mock-exams/class-lists                     choices: each exam class + "Upper Sixth Arts & Science" (admins)
//   GET    /mock-exams/class-lists/students?classIds=[&subClassIds=]   combined list, A-Z (admins)
//   GET    /mock-exams/class-lists/pdf?classIds=[&subClassIds=&columns=&orientation=&title=]

import { Router, Request, Response } from 'express';
import { authenticate, authorize } from '../middleware/auth.middleware';
import * as mock from '../services/mockExamService';
import { hasTeacherAccess } from '../services/teacherService';
import { generateClassListPdf } from '../services/classListFormService';
import { getAcademicYearId } from '../../../utils/academicYear';
import prisma from '../../../config/db';

const router = Router();
router.use(authenticate);

const ADMINS = ['SUPER_MANAGER', 'MANAGER', 'PRINCIPAL', 'VICE_PRINCIPAL', 'DEAN_OF_STUDIES'];
const MARK_ADMINS = ['SUPER_MANAGER', 'PRINCIPAL', 'VICE_PRINCIPAL'];

const q = (req: Request): any => (req as any).finalQuery ?? req.query;
const num = (v: any) => {
    const n = parseInt(String(v ?? ''), 10);
    return Number.isFinite(n) ? n : NaN;
};
const rolesOf = (req: Request): string[] => ((req as any).user?.role as string[]) || [];
const fail = (res: Response, e: any) => {
    if (e instanceof mock.MockError) return res.status(e.status).json({ success: false, error: e.message, details: e.details });
    console.error('Mock exam error:', e);
    return res.status(500).json({ success: false, error: e?.message || 'Internal server error' });
};

router.get('/', async (req, res) => {
    try {
        let yearId = num(q(req).academic_year_id);
        if (!Number.isFinite(yearId)) {
            const y = await prisma.academicYear.findFirst({ where: { is_current: true }, select: { id: true } });
            yearId = y?.id ?? NaN;
        }
        if (!Number.isFinite(yearId)) return res.json({ success: true, data: [] });
        res.json({ success: true, data: await mock.listMocks(yearId), default_class_ids: await mock.defaultClassIds(), default_grade_scale: mock.DEFAULT_SCALE });
    } catch (e) { return fail(res, e); }
});

// ---------------------------------------------------------------- combined class lists
// Only the examination classes (Form 5, Upper Sixth): every student of the chosen
// sub-classes of ONE class merged into one alphabetical list.

const byName = (a: string, b: string) => a.trim().localeCompare(b.trim(), 'en', { sensitivity: 'base' });

async function examClassesWithSubClasses(yearId: number) {
    const classes = await prisma.class.findMany({
        select: { id: true, name: true, sub_classes: { select: { id: true, name: true }, orderBy: { name: 'asc' } } },
        orderBy: { name: 'asc' },
    });
    const exam = classes.filter((c) => mock.isExamClass(c.name));
    const counts = await prisma.enrollment.groupBy({
        by: ['sub_class_id'],
        where: { academic_year_id: yearId, sub_class_id: { in: exam.flatMap((c) => c.sub_classes.map((s) => s.id)) }, student: { status: { not: 'WITHDRAWN' } } },
        _count: { _all: true },
    });
    const countOf = new Map(counts.map((c) => [c.sub_class_id, c._count._all]));
    return exam.map((c) => ({
        id: c.id,
        name: c.name,
        level: mock.levelOf(c.name),
        subClasses: c.sub_classes.map((s) => ({ id: s.id, name: s.name, students: countOf.get(s.id) ?? 0 })),
    }));
}

/** "UPPER SIXTH ARTS" + "UPPER SIXTH SCIENCE" -> "UPPER SIXTH ARTS & SCIENCE". */
function comboName(names: string[]) {
    const words = names.map((n) => n.trim().toUpperCase().split(/\s+/));
    let k = 0;
    while (words.every((w) => k < w.length - 1 && w[k] === words[0][k])) k++;
    if (k === 0) return words.map((w) => w.join(' ')).join(' & ');
    return `${words[0].slice(0, k).join(' ')} ${words.map((w) => w.slice(k).join(' ')).join(' & ')}`;
}

// Classes of the same examination level ("UPPER SIXTH ARTS", "UPPER SIXTH SCIENCE")
// can also be printed together as one list.
const examGroupOf = (name: string) =>
    (/^\s*(form\s*(5|five)|upper\s*six(th)?)/i.exec(name)?.[1] ?? name).toLowerCase().replace(/\s+/g, '').replace('five', '5').replace(/sixth$/, 'six');

async function classListChoices(yearId: number) {
    const classes = await examClassesWithSubClasses(yearId);
    const choices: { key: string; name: string; classIds: number[]; subClasses: { id: number; name: string; students: number }[] }[] = [];
    const groups = new Map<string, typeof classes>();
    for (const c of classes) groups.set(examGroupOf(c.name), [...(groups.get(examGroupOf(c.name)) ?? []), c]);
    for (const group of groups.values()) {
        for (const c of group) choices.push({ key: String(c.id), name: c.name, classIds: [c.id], subClasses: c.subClasses });
        if (group.length > 1) {
            choices.push({
                key: group.map((c) => c.id).join('+'),
                name: comboName(group.map((c) => c.name)),
                classIds: group.map((c) => c.id),
                subClasses: group.flatMap((c) => c.subClasses),
            });
        }
    }
    return choices;
}

/** The class(es) and the chosen sub-classes (all of them when none is given), checked. */
async function classListTarget(req: Request) {
    const yearId = await getAcademicYearId(Number.isFinite(num(q(req).academic_year_id)) ? num(q(req).academic_year_id) : undefined);
    if (!yearId) throw new mock.MockError(400, 'No academic year found.');
    const ids = [...new Set(String(q(req).class_ids ?? q(req).class_id ?? '').split(',').map((x) => parseInt(x.trim(), 10)).filter(Number.isFinite))];
    if (!ids.length) throw new mock.MockError(400, 'classIds is required.');
    const all = await examClassesWithSubClasses(yearId);
    const picked = ids.map((id) => all.find((c) => c.id === id));
    if (picked.some((c) => !c)) throw new mock.MockError(400, 'Combined class lists are only for the examination classes (Form 5, Upper Sixth).');
    const chosen = all.filter((c) => ids.includes(c.id)); // name order: "ARTS & SCIENCE" whatever order was asked
    if (new Set(chosen.map((c) => examGroupOf(c.name))).size > 1) throw new mock.MockError(400, 'Form 5 and Upper Sixth cannot be on the same list.');
    const name = chosen.length === 1 ? chosen[0].name : comboName(chosen.map((c) => c.name));
    const every = chosen.flatMap((c) => c.subClasses);
    const wanted = String(q(req).sub_class_ids ?? '').split(',').map((x) => parseInt(x.trim(), 10)).filter(Number.isFinite);
    const subClasses = wanted.length ? every.filter((s) => wanted.includes(s.id)) : every;
    if (wanted.length && subClasses.length !== new Set(wanted).size) throw new mock.MockError(400, `Choose sub-classes of ${name} only.`);
    if (!subClasses.length) throw new mock.MockError(400, `${name} has no sub-classes.`);
    return { yearId, cls: { ids: chosen.map((c) => c.id), name, subClasses: every }, subClasses };
}

router.get('/class-lists', authorize(ADMINS), async (req, res) => {
    try {
        const yearId = await getAcademicYearId(Number.isFinite(num(q(req).academic_year_id)) ? num(q(req).academic_year_id) : undefined);
        if (!yearId) return res.json({ success: true, data: [] });
        res.json({ success: true, data: await classListChoices(yearId) });
    } catch (e) { return fail(res, e); }
});

router.get('/class-lists/students', authorize(ADMINS), async (req, res) => {
    try {
        const { yearId, cls, subClasses } = await classListTarget(req);
        const enrollments = await prisma.enrollment.findMany({
            where: { academic_year_id: yearId, sub_class_id: { in: subClasses.map((s) => s.id) }, student: { status: { not: 'WITHDRAWN' } } },
            select: { sub_class_id: true, student: { select: { id: true, name: true, matricule: true, gender: true } } },
        });
        const nameOf = new Map(subClasses.map((s) => [s.id, s.name]));
        const students = enrollments
            .map((e) => ({ ...e.student, subClassId: e.sub_class_id, subClassName: nameOf.get(e.sub_class_id!) ?? '' }))
            .sort((a, b) => byName(a.name, b.name));
        res.json({ success: true, data: { classIds: cls.ids, className: cls.name, subClasses, students } });
    } catch (e) { return fail(res, e); }
});

router.get('/class-lists/pdf', authorize(ADMINS), async (req, res) => {
    try {
        const { yearId, cls, subClasses } = await classListTarget(req);
        const columns = String(q(req).columns ?? 'matricule,sex,sub_class').split(',').map((x) => x.trim()).filter(Boolean).slice(0, 20);
        const orientation = q(req).orientation === 'landscape' ? 'landscape' : 'portrait';
        const title = String(q(req).title ?? '').trim();
        const { buffer, filename } = await generateClassListPdf({
            subClassIds: subClasses.map((s) => s.id),
            academicYearId: yearId,
            columns,
            orientation,
            documentTitle: title || 'Combined Class List',
            combine: true,
            combinedClassName: subClasses.length === cls.subClasses.length
                ? cls.name.toUpperCase()
                : `${cls.name.toUpperCase()} (${subClasses.map((s) => s.name).join(', ')})`,
        });
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.send(buffer);
    } catch (e) { return fail(res, e); }
});

router.post('/', authorize(ADMINS), async (req, res) => {
    try { res.status(201).json({ success: true, data: await mock.saveMock(null, req.body ?? {}, (req as any).user.id) }); }
    catch (e) { return fail(res, e); }
});

router.put('/:id', authorize(ADMINS), async (req, res) => {
    try { res.json({ success: true, data: await mock.saveMock(num(req.params.id), req.body ?? {}, (req as any).user.id) }); }
    catch (e) { return fail(res, e); }
});

router.delete('/:id', authorize(ADMINS), async (req, res) => {
    try { await mock.removeMock(num(req.params.id)); res.json({ success: true }); }
    catch (e) { return fail(res, e); }
});

/**
 * The classes (sub-classes) of this mock and their subjects that the user may enter marks
 * for: every one for admins, only the subjects a teacher teaches there (timetable) otherwise.
 * GET /mock-exams/:id/classes
 */
router.get('/:id/classes', authorize([...ADMINS, 'TEACHER']), async (req, res) => {
    try {
        const m = await prisma.mockExam.findFirst({ where: { id: num(req.params.id), removed: false } });
        if (!m) return res.status(404).json({ success: false, error: 'Mock exam not found.' });
        const admin = rolesOf(req).some((r) => ADMINS.includes(r));
        const subClasses = await prisma.subClass.findMany({
            where: { class_id: { in: m.class_ids } },
            select: { id: true, name: true, class: { select: { name: true } }, sub_class_subjects: { select: { subject: { select: { id: true, name: true } } } } },
            orderBy: { name: 'asc' },
        });
        let teaches: Set<string> | null = null;
        if (!admin) {
            const tp = await prisma.teacherPeriod.findMany({
                where: { teacher_id: (req as any).user.id, academic_year_id: m.academic_year_id, sub_class_id: { in: subClasses.map((s) => s.id) } },
                select: { sub_class_id: true, subject_id: true },
            });
            teaches = new Set(tp.map((t) => `${t.sub_class_id}|${t.subject_id}`));
        }
        const data = subClasses
            .map((s) => ({
                id: s.id,
                name: s.name,
                className: s.class.name,
                subjects: s.sub_class_subjects
                    .map((x) => x.subject)
                    .filter((sub) => !teaches || teaches.has(`${s.id}|${sub.id}`))
                    .sort((a, b) => a.name.localeCompare(b.name)),
            }))
            .filter((s) => s.subjects.length > 0);
        res.json({ success: true, data });
    } catch (e) { return fail(res, e); }
});

/** Teachers: only a subject they teach in that class. */
async function sheetAccess(req: Request, mockId: number, subClassId: number, subjectId: number) {
    if (rolesOf(req).some((r) => MARK_ADMINS.includes(r))) return { ok: true, admin: true };
    const m = await prisma.mockExam.findUnique({ where: { id: mockId }, select: { academic_year_id: true } });
    if (!m) return { ok: false, admin: false };
    return { ok: await hasTeacherAccess((req as any).user.id, subjectId, subClassId, m.academic_year_id), admin: false };
}

router.get('/:id/sheet', authorize([...MARK_ADMINS, 'TEACHER']), async (req, res) => {
    try {
        const id = num(req.params.id), subClassId = num(q(req).sub_class_id), subjectId = num(q(req).subject_id);
        if ([id, subClassId, subjectId].some(isNaN)) return res.status(400).json({ success: false, error: 'mock, subClassId and subjectId are required' });
        const access = await sheetAccess(req, id, subClassId, subjectId);
        if (!access.ok) return res.status(403).json({ success: false, error: 'Access denied: you do not teach this subject in this class.' });
        res.json({ success: true, data: await mock.getSheet(id, subClassId, subjectId, access.admin) });
    } catch (e) { return fail(res, e); }
});

router.post('/:id/marks', authorize([...MARK_ADMINS, 'TEACHER']), async (req, res) => {
    try {
        const id = num(req.params.id), subClassId = num(req.body?.sub_class_id), subjectId = num(req.body?.subject_id);
        if ([id, subClassId, subjectId].some(isNaN)) return res.status(400).json({ success: false, error: 'mock, subClassId and subjectId are required' });
        const access = await sheetAccess(req, id, subClassId, subjectId);
        if (!access.ok) return res.status(403).json({ success: false, error: 'Access denied: you do not teach this subject in this class.' });
        res.json({
            success: true,
            data: await mock.saveSheet({ mock_id: id, sub_class_id: subClassId, subject_id: subjectId, teacher_id: (req as any).user.id, is_admin: access.admin, marks: req.body?.marks }),
        });
    } catch (e) { return fail(res, e); }
});

router.get('/:id/results', authorize(ADMINS), async (req, res) => {
    try {
        const id = num(req.params.id), subClassId = num(q(req).sub_class_id);
        if ([id, subClassId].some(isNaN)) return res.status(400).json({ success: false, error: 'mock and subClassId are required' });
        res.json({ success: true, data: await mock.getResults(id, subClassId) });
    } catch (e) { return fail(res, e); }
});

router.get('/:id/results/pdf', authorize(ADMINS), async (req, res) => {
    try {
        const id = num(req.params.id), subClassId = num(q(req).sub_class_id), studentId = num(q(req).student_id);
        if ([id, subClassId].some(isNaN)) return res.status(400).json({ success: false, error: 'mock and subClassId are required' });
        const { buffer, filename } = await mock.resultsPdf(id, subClassId, Number.isFinite(studentId) ? studentId : undefined);
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.send(buffer);
    } catch (e) { return fail(res, e); }
});

export default router;
