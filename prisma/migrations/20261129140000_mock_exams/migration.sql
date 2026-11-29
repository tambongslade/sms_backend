-- Mock exams (Form 5 / Upper Sixth), separate from the sequences, and their marks.
CREATE TABLE "MockExam" (
    "id" SERIAL NOT NULL,
    "name" TEXT NOT NULL,
    "academic_year_id" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "submission_opens_at" TIMESTAMP(3),
    "submission_deadline" TIMESTAMP(3),
    "class_ids" INTEGER[],
    "grade_scale" JSONB,
    "removed" BOOLEAN NOT NULL DEFAULT false,
    "created_by_id" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "server_id" TEXT,
    "checksum" TEXT,
    CONSTRAINT "MockExam_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "MockExam_academic_year_id_idx" ON "MockExam"("academic_year_id");
ALTER TABLE "MockExam" ADD CONSTRAINT "MockExam_academic_year_id_fkey" FOREIGN KEY ("academic_year_id") REFERENCES "AcademicYear"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MockExam" ADD CONSTRAINT "MockExam_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "MockMark" (
    "id" SERIAL NOT NULL,
    "mock_exam_id" INTEGER NOT NULL,
    "enrollment_id" INTEGER NOT NULL,
    "sub_class_subject_id" INTEGER NOT NULL,
    "score" DOUBLE PRECISION,
    "teacher_id" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "server_id" TEXT,
    "checksum" TEXT,
    CONSTRAINT "MockMark_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "MockMark_mock_exam_id_enrollment_id_sub_class_subject_id_key" ON "MockMark"("mock_exam_id", "enrollment_id", "sub_class_subject_id");
CREATE INDEX "MockMark_sub_class_subject_id_mock_exam_id_idx" ON "MockMark"("sub_class_subject_id", "mock_exam_id");
ALTER TABLE "MockMark" ADD CONSTRAINT "MockMark_mock_exam_id_fkey" FOREIGN KEY ("mock_exam_id") REFERENCES "MockExam"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "MockMark" ADD CONSTRAINT "MockMark_enrollment_id_fkey" FOREIGN KEY ("enrollment_id") REFERENCES "Enrollment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MockMark" ADD CONSTRAINT "MockMark_sub_class_subject_id_fkey" FOREIGN KEY ("sub_class_subject_id") REFERENCES "SubClassSubject"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MockMark" ADD CONSTRAINT "MockMark_teacher_id_fkey" FOREIGN KEY ("teacher_id") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
