import { useRef, useState } from "react";
import { useParams } from "react-router-dom";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { AlertCircle, CheckCircle2, Loader2, Lock, Pencil, Plus, Search, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { useCreateQuestion, useDeleteQuestion, useQuestions, useUpdateQuestion } from "@/api/trainer";
import type { ApiError } from "@/api/client";
import type { OptionKey, Question } from "@/types/learning";
import { cn } from "@/lib/utils";
import { PageHeader } from "@/components/layout/PageHeader";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { EmptyState } from "@/components/ui/states";
import { BatchAccessState, ListSkeleton, SectionError } from "@/components/learning/shared";
import { TrainerBatchPicker, useTrainerBatch } from "./TrainerBatchPicker";

const OPTIONS: OptionKey[] = ["A", "B", "C", "D"];
const field = (label: string, max: number) => z.string().trim().min(1, `Enter ${label}`).max(max, `Keep it under ${max} characters`);

const optionKey = (k: OptionKey) => `option_${k.toLowerCase()}` as "option_a" | "option_b" | "option_c" | "option_d";

const schema = z
  .object({
    question_text: field("the question", 1000),
    option_a: field("option A", 300),
    option_b: field("option B", 300),
    option_c: field("option C", 300),
    option_d: field("option D", 300),
    correct_option: z.enum(["A", "B", "C", "D"], { errorMap: () => ({ message: "Choose the correct option" }) }),
  })
  .superRefine((v, ctx) => {
    const seen = new Map<string, OptionKey>();
    for (const k of OPTIONS) {
      const name = optionKey(k);
      const normalized = v[name].trim().toLowerCase();
      if (!normalized) continue;
      const first = seen.get(normalized);
      if (first) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [name],
          message: `Duplicate of Option ${first}. All options must be different.`,
        });
      } else {
        seen.set(normalized, k);
      }
    }
  });
type Values = z.infer<typeof schema>;

// No correct option is chosen at first, so the radio group starts empty.
const EMPTY: Partial<Values> = { question_text: "", option_a: "", option_b: "", option_c: "", option_d: "" };

/**
 * ELAM-190 · T31 — Question bank at /trainer/batches/:id/questions (ELAM-247 layout, ELAM-248/250 form and
 * validation, ELAM-249 list, ELAM-251 APIs, ELAM-252 states).
 * Note: the earlier design had admins create questions and trainers only publish tests; this ticket has the trainer create them.
 */
export function QuestionBankPage() {
  const { id = "" } = useParams();
  const { batch } = useTrainerBatch(id);
  const questions = useQuestions(id);
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<Question | null>(null);
  const [deleting, setDeleting] = useState<Question | null>(null);
  const closed = batch?.status === "CLOSED";

  if (questions.isError) {
    const access = BatchAccessState({ error: questions.error, home: "/trainer" });
    if (access) return access;
  }

  const all = questions.data ?? [];
  const q = query.trim().toLowerCase();
  const shown = q
    ? all.filter((x) => [x.question_text, x.option_a, x.option_b, x.option_c, x.option_d].some((t) => t.toLowerCase().includes(q)))
    : all;

  return (
    <div>
      <PageHeader title="Question bank" description="Multiple-choice questions for this batch's tests." />
      <TrainerBatchPicker
        batchId={id}
        section="questions"
        extra={questions.data ? [["Questions", <span data-testid="question-count">{all.length}</span>]] : undefined}
      />

      <div className="grid gap-4 lg:grid-cols-[minmax(0,26rem)_minmax(0,1fr)]">
        <QuestionForm key={id} batchId={id} disabled={closed} />

        <Card className="min-w-0">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b p-3">
            <h2 className="text-sm font-semibold">
              Questions {questions.data && <span className="font-normal text-muted-foreground">({q ? `${shown.length} of ${all.length}` : all.length})</span>}
            </h2>
            {all.length > 0 && (
              <div className="relative w-full sm:w-64">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
                <Input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search questions" aria-label="Search questions" className="pl-8" />
              </div>
            )}
          </div>
          {questions.isLoading ? (
            <ListSkeleton rows={4} label="Loading questions…" />
          ) : questions.isError ? (
            <SectionError title="Couldn't load questions" error={questions.error} onRetry={() => questions.refetch()} />
          ) : all.length === 0 ? (
            <EmptyState title="No questions yet — add the first one" description={closed ? "This batch is closed." : "Use the form to add a multiple-choice question."} />
          ) : shown.length === 0 ? (
            <EmptyState title="No questions match" action={<Button variant="outline" size="sm" onClick={() => setQuery("")}>Clear search</Button>} />
          ) : (
            <ol className="divide-y" aria-label="Questions">
              {shown.map((x) => (
                <QuestionItem
                  key={String(x.id)}
                  q={x}
                  disabled={closed}
                  onEdit={() => setEditing(x)}
                  onDelete={() => setDeleting(x)}
                />
              ))}
            </ol>
          )}
        </Card>
      </div>

      <EditQuestionDialog
        batchId={id}
        question={editing}
        onClose={() => setEditing(null)}
      />
      <DeleteQuestionDialog
        batchId={id}
        question={deleting}
        onClose={() => setDeleting(null)}
      />
    </div>
  );
}

function QuestionItem({ q, disabled, onEdit, onDelete }: { q: Question; disabled: boolean; onEdit: () => void; onDelete: () => void }) {
  return (
    <li className="space-y-2 p-4" data-testid="question-item">
      <div className="flex items-start justify-between gap-3">
        <p className="min-w-0 flex-1 whitespace-pre-wrap break-words font-medium">{q.question_text}</p>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onEdit}
            disabled={disabled}
            aria-label="Edit question"
            title={disabled ? "Batch is closed" : "Edit question"}
          >
            <Pencil className="size-4" aria-hidden="true" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onDelete}
            disabled={disabled}
            aria-label="Delete question"
            title={disabled ? "Batch is closed" : "Delete question"}
            className="text-destructive hover:text-destructive"
          >
            <Trash2 className="size-4" aria-hidden="true" />
          </Button>
        </div>
      </div>
      <ul className="grid gap-1.5 sm:grid-cols-2">
        {OPTIONS.map((k) => {
          const correct = q.correct_option === k;
          return (
            <li
              key={k}
              data-correct={correct || undefined}
              className={cn("flex items-start gap-2 rounded-md border px-2.5 py-1.5 text-sm", correct ? "border-success/50 bg-success/10" : "bg-background")}
            >
              <span className="font-semibold">{k}.</span>
              <span className="min-w-0 flex-1 break-words">{q[optionKey(k)]}</span>
              {correct && (
                <Badge variant="success" className="shrink-0"><CheckCircle2 aria-hidden="true" /> Correct</Badge>
              )}
            </li>
          );
        })}
      </ul>
    </li>
  );
}

function QuestionForm({ batchId, disabled }: { batchId: string; disabled: boolean }) {
  const create = useCreateQuestion(batchId);
  const [serverError, setServerError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const { register, handleSubmit, reset, setError, formState: { errors } } = useForm<Values>({
    resolver: zodResolver(schema),
    defaultValues: EMPTY,
  });

  const onSubmit = async (v: Values) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setServerError(null);
    try {
      await create.mutateAsync(v); // zod has already trimmed every field
      toast.success("Question added");
      reset({ ...EMPTY, correct_option: undefined });
    } catch (e) {
      const err = e as ApiError;
      const fields = err.details?.fields as Record<string, string | string[]> | undefined;
      if (fields && typeof fields === "object") {
        for (const [k, msg] of Object.entries(fields)) {
          if (k === "question_text" || k === "option_a" || k === "option_b" || k === "option_c" || k === "option_d" || k === "correct_option") {
            const first = Array.isArray(msg) ? msg[0] : msg;
            if (first) setError(k, { type: "server", message: String(first) });
          }
        }
      }
      // Keep what the trainer typed so nothing is lost.
      setServerError(err.message || "Couldn't add the question. Try again.");
    } finally {
      inFlight.current = false;
    }
  };

  return (
    <Card className="h-fit">
      <h2 className="border-b px-4 py-3 text-sm font-semibold">Add a question</h2>
      <CardContent className="pt-4">
        {disabled && (
          <Alert variant="warning" className="mb-3">
            <Lock />
            <AlertTitle>This batch is closed</AlertTitle>
            <AlertDescription>Questions can be viewed but not added.</AlertDescription>
          </Alert>
        )}
        <form onSubmit={handleSubmit(onSubmit)} noValidate>
          <fieldset disabled={disabled || create.isPending} className="space-y-3">
            {serverError && <Alert variant="destructive"><AlertCircle /><AlertDescription>{serverError}</AlertDescription></Alert>}
            <FormField id="q-text" label="Question" error={errors.question_text?.message}>
              <Textarea id="q-text" rows={3} aria-invalid={!!errors.question_text} {...register("question_text")} />
            </FormField>
            {OPTIONS.map((k) => {
              const name = optionKey(k);
              return (
                <FormField key={k} id={`q-${name}`} label={`Option ${k}`} error={errors[name]?.message}>
                  <Input id={`q-${name}`} aria-invalid={!!errors[name]} {...register(name)} />
                </FormField>
              );
            })}
            <fieldset aria-describedby={errors.correct_option ? "q-correct-error" : undefined}>
              <legend className="mb-1.5 text-sm font-medium">Correct option</legend>
              <div className="flex flex-wrap gap-2">
                {OPTIONS.map((k) => (
                  <label key={k} className="flex cursor-pointer items-center gap-1.5 rounded-md border px-3 py-1.5 text-sm has-[:checked]:border-primary has-[:checked]:bg-primary/10">
                    <input type="radio" value={k} className="accent-[var(--color-primary)]" {...register("correct_option")} />
                    {k}
                  </label>
                ))}
              </div>
              {errors.correct_option && <p id="q-correct-error" className="mt-1.5 text-xs text-destructive">{errors.correct_option.message}</p>}
            </fieldset>
            <Button type="submit" className="w-full">
              {create.isPending ? <Loader2 className="animate-spin" aria-hidden="true" /> : <Plus aria-hidden="true" />}
              {create.isPending ? "Adding…" : "Add question"}
            </Button>
          </fieldset>
        </form>
      </CardContent>
    </Card>
  );
}

function EditQuestionDialog({ batchId, question, onClose }: { batchId: string; question: Question | null; onClose: () => void }) {
  return (
    <Dialog open={!!question} onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>Edit question</DialogTitle>
          <DialogDescription>Update the question text, options, or correct answer.</DialogDescription>
        </DialogHeader>
        {question && <EditQuestionForm key={String(question.id)} batchId={batchId} question={question} onClose={onClose} />}
      </DialogContent>
    </Dialog>
  );
}

function EditQuestionForm({ batchId, question, onClose }: { batchId: string; question: Question; onClose: () => void }) {
  const update = useUpdateQuestion(batchId);
  const [serverError, setServerError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const { register, handleSubmit, setError, formState: { errors } } = useForm<Values>({
    resolver: zodResolver(schema),
    defaultValues: {
      question_text: question.question_text,
      option_a: question.option_a,
      option_b: question.option_b,
      option_c: question.option_c,
      option_d: question.option_d,
      correct_option: question.correct_option,
    },
  });

  const onSubmit = async (v: Values) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setServerError(null);
    try {
      await update.mutateAsync({ questionId: question.id, input: v });
      toast.success("Question updated");
      onClose();
    } catch (e) {
      const err = e as ApiError;
      const fields = err.details?.fields as Record<string, string | string[]> | undefined;
      if (fields && typeof fields === "object") {
        for (const [k, msg] of Object.entries(fields)) {
          if (k === "question_text" || k === "option_a" || k === "option_b" || k === "option_c" || k === "option_d" || k === "correct_option") {
            const first = Array.isArray(msg) ? msg[0] : msg;
            if (first) setError(k, { type: "server", message: String(first) });
          }
        }
      }
      setServerError(err.message || "Couldn't update the question. Try again.");
    } finally {
      inFlight.current = false;
    }
  };

  return (
    <form onSubmit={handleSubmit(onSubmit)} noValidate>
      <fieldset disabled={update.isPending} className="space-y-3">
        {serverError && <Alert variant="destructive"><AlertCircle /><AlertDescription>{serverError}</AlertDescription></Alert>}
        <FormField id="edit-q-text" label="Question" error={errors.question_text?.message}>
          <Textarea id="edit-q-text" rows={3} aria-invalid={!!errors.question_text} {...register("question_text")} />
        </FormField>
        {OPTIONS.map((k) => {
          const name = optionKey(k);
          return (
            <FormField key={k} id={`edit-q-${name}`} label={`Option ${k}`} error={errors[name]?.message}>
              <Input id={`edit-q-${name}`} aria-invalid={!!errors[name]} {...register(name)} />
            </FormField>
          );
        })}
        <fieldset aria-describedby={errors.correct_option ? "edit-q-correct-error" : undefined}>
          <legend className="mb-1.5 text-sm font-medium">Correct option</legend>
          <div className="flex flex-wrap gap-2">
            {OPTIONS.map((k) => (
              <label key={k} className="flex cursor-pointer items-center gap-1.5 rounded-md border px-3 py-1.5 text-sm has-[:checked]:border-primary has-[:checked]:bg-primary/10">
                <input type="radio" value={k} className="accent-[var(--color-primary)]" {...register("correct_option")} />
                {k}
              </label>
            ))}
          </div>
          {errors.correct_option && <p id="edit-q-correct-error" className="mt-1.5 text-xs text-destructive">{errors.correct_option.message}</p>}
        </fieldset>
        <DialogFooter className="pt-2">
          <Button type="button" variant="outline" onClick={onClose} disabled={update.isPending}>Cancel</Button>
          <Button type="submit">
            {update.isPending && <Loader2 className="animate-spin" aria-hidden="true" />}
            {update.isPending ? "Saving…" : "Save changes"}
          </Button>
        </DialogFooter>
      </fieldset>
    </form>
  );
}

function DeleteQuestionDialog({ batchId, question, onClose }: { batchId: string; question: Question | null; onClose: () => void }) {
  const remove = useDeleteQuestion(batchId);
  const [serverError, setServerError] = useState<string | null>(null);

  const handleClose = () => {
    setServerError(null);
    onClose();
  };

  const onConfirm = async () => {
    if (!question || remove.isPending) return;
    setServerError(null);
    try {
      await remove.mutateAsync(question.id);
      toast.success("Question deleted");
      handleClose();
    } catch (e) {
      const err = e as ApiError;
      setServerError(err.message || "Couldn't delete this question.");
    }
  };

  return (
    <Dialog open={!!question} onOpenChange={(o) => { if (!o && !remove.isPending) handleClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Delete question?</DialogTitle>
          <DialogDescription>
            This permanently removes the question from the question bank. Questions already published under a test can't be deleted.
          </DialogDescription>
        </DialogHeader>
        {question && (
          <p className="rounded-md border bg-muted/50 px-3 py-2 text-sm break-words">{question.question_text}</p>
        )}
        {serverError && (
          <Alert variant="destructive">
            <AlertCircle />
            <AlertDescription>{serverError}</AlertDescription>
          </Alert>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={handleClose} disabled={remove.isPending}>Cancel</Button>
          <Button type="button" variant="destructive" onClick={onConfirm} disabled={remove.isPending}>
            {remove.isPending && <Loader2 className="animate-spin" aria-hidden="true" />}
            {remove.isPending ? "Deleting…" : "Delete question"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
