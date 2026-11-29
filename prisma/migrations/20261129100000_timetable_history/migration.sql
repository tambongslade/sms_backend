-- Timetable history: a slot is valid from valid_from to valid_to (dates, inclusive).
-- NULL valid_from = since the start of the year, NULL valid_to = still in the timetable.
-- Changing or clearing a slot closes the old row (valid_to = the day before) instead of
-- deleting it, so past days keep their timetable and their attendance.
ALTER TABLE "TeacherPeriod" ADD COLUMN "valid_from" DATE;
ALTER TABLE "TeacherPeriod" ADD COLUMN "valid_to" DATE;
ALTER TABLE "TeacherPeriod" ADD COLUMN "ended_by_id" INTEGER;
CREATE INDEX "TeacherPeriod_academic_year_id_valid_to_idx" ON "TeacherPeriod"("academic_year_id", "valid_to");

-- The same teacher + subject + period + class may now exist several times (once per
-- version), so the old uniqueness applies only to the rows still in the timetable.
-- (The index has had several names over the years.)
DROP INDEX IF EXISTS "TeacherPeriod_teacher_id_subject_id_period_id_sub_class_id__key";
DROP INDEX IF EXISTS "TeacherPeriod_teacher_id_subject_id_period_id_sub_class_id_a_key";
DROP INDEX IF EXISTS "TeacherPeriod_teacher_id_subject_id_period_id_sub_class_id_key";
CREATE UNIQUE INDEX "TeacherPeriod_current_slot_unique" ON "TeacherPeriod"("teacher_id", "subject_id", "period_id", "sub_class_id", "academic_year_id") WHERE "valid_to" IS NULL;
