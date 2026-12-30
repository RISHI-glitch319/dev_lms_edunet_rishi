import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { AlertCircle } from "lucide-react";
import { toast } from "sonner";
import { useSaveCourse } from "@/api/admin";
import type { ApiError } from "@/api/client";
import type { Course } from "@/types/admin";
import { FormDialog } from "@/components/admin/FormDialog";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";

const MAX_DESC = 1000;
const schema = z.object({
  course_code: z
    .string()
    .trim()
    .max(50, "Keep it under 50 characters")
    .refine((v) => !v || /^[A-Za-z0-9-]+$/.test(v), "Use letters, numbers, and hyphens only"),
  title: z.string().trim().min(1, "Enter a course title").max(200, "Keep it under 200 characters"),
  description: z.string().trim().max(MAX_DESC, `Keep it under ${MAX_DESC} characters`),
});
type FormValues = z.infer<typeof schema>;

/**
 * ELAM-12 · T11 — create a course (ELAM-46, POST /api/courses, then opens the builder) or
 * edit its code, title and description (ELAM-129, PUT /api/courses/:id). Publish status is untouched.
 */
export function CourseDetailsDialog({ open, onOpenChange, course }: { open: boolean; onOpenChange: (o: boolean) => void; course?: Course }) {
  const save = useSaveCourse();
  const navigate = useNavigate();
  const [serverError, setServerError] = useState<string | null>(null);
  const { register, handleSubmit, reset, setError, watch, formState: { errors, isDirty } } = useForm<FormValues>({
    resolver: zodResolver(schema),
    defaultValues: { course_code: "", title: "", description: "" },
  });
  useEffect(() => {
    if (open) {
      reset(course ? { course_code: course.course_code ?? "", title: course.title, description: course.description } : { course_code: "", title: "", description: "" });
      setServerError(null);
    }
  }, [open, course, reset]);

  const descLength = watch("description")?.length ?? 0;

  const onSubmit = async (v: FormValues) => {
    setServerError(null);
    const payload = {
      ...(v.course_code.trim() ? { course_code: v.course_code.trim().toUpperCase() } : {}),
      title: v.title.trim(),
      description: v.description.trim(),
    };
    try {
      const saved = await save.mutateAsync({ id: course?.id, input: payload });
      onOpenChange(false);
      if (course) toast.success("Course details saved");
      else {
        toast.success(`"${saved.title}" created — now add its modules`);
        navigate(`/admin/courses/${saved.id}`);
      }
    } catch (e) {
      const err = e as ApiError;
      if (err.status === 409 && err.code === "DUPLICATE_COURSE_CODE") {
        setError("course_code", { message: err.message }, { shouldFocus: true });
      } else {
        setServerError(err.message);
      }
    }
  };

  return (
    <FormDialog
      open={open}
      onOpenChange={onOpenChange}
      title={course ? "Edit course details" : "New course"}
      description={course ? "Change the code, title or description. This doesn't change whether the course is published." : "Give the course a code and title. You'll add its modules next."}
      formId="course-form"
      submitLabel={course ? "Save changes" : "Create and add modules"}
      dirty={isDirty}
      saving={save.isPending}
    >
      <form id="course-form" onSubmit={handleSubmit(onSubmit)} noValidate>
        <fieldset disabled={save.isPending} className="space-y-4 pb-2">
          {serverError && <Alert variant="destructive"><AlertCircle /><AlertDescription>{serverError}</AlertDescription></Alert>}
          <div className="grid gap-4 sm:grid-cols-3">
            <FormField id="course-code" label="Course code" error={errors.course_code?.message} hint="e.g. PY-101 (leave blank to auto-generate)">
              <Input id="course-code" className="font-mono uppercase" placeholder="CRS-001" autoCapitalize="characters" aria-invalid={!!errors.course_code} {...register("course_code")} />
            </FormField>
            <div className="sm:col-span-2">
              <FormField id="course-title" label="Title" error={errors.title?.message}>
                <Input id="course-title" aria-invalid={!!errors.title} {...register("title")} />
              </FormField>
            </div>
          </div>
          <FormField id="course-description" label="Description (optional)" error={errors.description?.message}
            hint={<span className={descLength > MAX_DESC ? "text-destructive" : undefined}>{descLength} / {MAX_DESC}</span>}>
            <Textarea id="course-description" rows={4} aria-invalid={!!errors.description} {...register("description")} />
          </FormField>
        </fieldset>
      </form>
    </FormDialog>
  );
}
