-- Examination structure: a submission window (opens / closes) per sequence, CA schemes per
-- group of classes, and the CA / exam marks a sequence mark is worked out from.
ALTER TABLE "ExamSequence" ADD COLUMN "submission_opens_at" TIMESTAMP(3);

CREATE TABLE "SequenceAssessmentScheme" (
    "id" SERIAL NOT NULL,
    "exam_sequence_id" INTEGER NOT NULL,
    "name" TEXT,
    "ca_count" INTEGER NOT NULL DEFAULT 0,
    "ca_weight" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "exam_weight" DOUBLE PRECISION NOT NULL DEFAULT 100,
    "class_ids" INTEGER[],
    "removed" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "server_id" TEXT,
    "checksum" TEXT,
    CONSTRAINT "SequenceAssessmentScheme_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "SequenceAssessmentScheme_exam_sequence_id_idx" ON "SequenceAssessmentScheme"("exam_sequence_id");
ALTER TABLE "SequenceAssessmentScheme" ADD CONSTRAINT "SequenceAssessmentScheme_exam_sequence_id_fkey" FOREIGN KEY ("exam_sequence_id") REFERENCES "ExamSequence"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "MarkComponent" (
    "id" SERIAL NOT NULL,
    "exam_sequence_id" INTEGER NOT NULL,
    "enrollment_id" INTEGER NOT NULL,
    "sub_class_subject_id" INTEGER NOT NULL,
    "component" TEXT NOT NULL,
    "score" DOUBLE PRECISION,
    "teacher_id" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "server_id" TEXT,
    "checksum" TEXT,
    CONSTRAINT "MarkComponent_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "MarkComponent_exam_sequence_id_enrollment_id_sub_class_subject_id_component_key" ON "MarkComponent"("exam_sequence_id", "enrollment_id", "sub_class_subject_id", "component");
CREATE INDEX "MarkComponent_sub_class_subject_id_exam_sequence_id_idx" ON "MarkComponent"("sub_class_subject_id", "exam_sequence_id");
ALTER TABLE "MarkComponent" ADD CONSTRAINT "MarkComponent_exam_sequence_id_fkey" FOREIGN KEY ("exam_sequence_id") REFERENCES "ExamSequence"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "MarkComponent" ADD CONSTRAINT "MarkComponent_enrollment_id_fkey" FOREIGN KEY ("enrollment_id") REFERENCES "Enrollment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MarkComponent" ADD CONSTRAINT "MarkComponent_sub_class_subject_id_fkey" FOREIGN KEY ("sub_class_subject_id") REFERENCES "SubClassSubject"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MarkComponent" ADD CONSTRAINT "MarkComponent_teacher_id_fkey" FOREIGN KEY ("teacher_id") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
