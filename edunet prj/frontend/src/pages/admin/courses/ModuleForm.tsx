import { useEffect, useId, useRef, useState, type DragEvent } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { AlertCircle, ExternalLink, Eye, EyeOff, FileText, Loader2, Plus, Upload, X } from "lucide-react";
import { toast } from "sonner";
import { useSaveModule } from "@/api/admin";
import { fetchPdfObjectUrl, type ApiError } from "@/api/client";
import type { CourseModule, EntityId } from "@/types/admin";
import { cn } from "@/lib/utils";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { FormField } from "@/components/ui/form-field";
import { Input } from "@/components/ui/input";
import { PdfPreview, useFileObjectUrl } from "@/components/ui/pdf-preview";

const MAX_PDF_MB = 20;

const isValidHttpUrl = (raw: string): boolean => {
  try {
    const url = new URL(raw);
    return (url.protocol === "https:" || url.protocol === "http:") && url.hostname.includes(".");
  } catch {
    return false;
  }
};

const schema = z.object({
  title: z.string().trim().min(1, "Enter a module title").max(200, "Keep it under 200 characters"),
  video_url: z
    .string()
    .trim()
    .refine((v) => !v || isValidHttpUrl(v), "Enter a full link starting with http:// or https://"),
});
type FormValues = z.infer<typeof schema>;

export const formatBytes = (n?: number) =>
  n === undefined ? "" : n >= 1024 * 1024 ? `${(n / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;

function checkPdf(file: File): string | null {
  const isPdf = file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf");
  if (!isPdf) return `"${file.name}" isn't a PDF. Choose a .pdf file.`;
  if (file.size > MAX_PDF_MB * 1024 * 1024) return `"${file.name}" is ${formatBytes(file.size)}. PDFs can be up to ${MAX_PDF_MB} MB.`;
  return null;
}

/**
 * Supports uploading a PDF, adding a video/resource link, or BOTH in the same module.
 * At least one of the two is required.
 */
export function ModuleForm({
  courseId,
  module,
  formId,
  onSaved,
  onStateChange,
  showSubmit = true,
}: {
  courseId: EntityId;
  module?: CourseModule;
  formId: string;
  onSaved?: () => void;
  onStateChange?: (s: { dirty: boolean; saving: boolean }) => void;
  showSubmit?: boolean;
}) {
  const save = useSaveModule(courseId);
  const fileInputId = useId();
  const fileInput = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [removeCurrentPdf, setRemoveCurrentPdf] = useState(false);
  const [showPreview, setShowPreview] = useState(true);
  const [existingPreviewUrl, setExistingPreviewUrl] = useState<string | null>(null);
  const [loadingExistingPreview, setLoadingExistingPreview] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const selectedPreviewUrl = useFileObjectUrl(file);

  const initialVideoUrl =
    module?.material_type === "VIDEO_LINK"
      ? module.material_url
      : (module?.video_url ?? "");

  const defaults: FormValues = module
    ? { title: module.title, video_url: initialVideoUrl }
    : { title: "", video_url: "" };

  const { register, handleSubmit, reset, formState: { errors, isDirty } } = useForm<FormValues>({
    resolver: zodResolver(schema),
    defaultValues: defaults,
  });

  const keepsCurrentPdf = module?.material_type === "PDF" && !file && !removeCurrentPdf;
  const saving = save.isPending;

  useEffect(() => {
    onStateChange?.({ dirty: isDirty || !!file || removeCurrentPdf, saving });
  }, [isDirty, file, removeCurrentPdf, saving, onStateChange]);

  useEffect(() => () => {
    if (existingPreviewUrl) URL.revokeObjectURL(existingPreviewUrl);
  }, [existingPreviewUrl]);

  const toggleExistingPreview = async () => {
    if (existingPreviewUrl) {
      URL.revokeObjectURL(existingPreviewUrl);
      setExistingPreviewUrl(null);
      return;
    }
    if (!module || loadingExistingPreview) return;
    setLoadingExistingPreview(true);
    try {
      const url = await fetchPdfObjectUrl(module.material_url);
      setExistingPreviewUrl(url);
    } catch (e) {
      toast.error((e as ApiError).message || "Couldn't load the PDF preview.");
    } finally {
      setLoadingExistingPreview(false);
    }
  };

  const pick = (f: File | undefined) => {
    if (!f) return;
    const problem = checkPdf(f);
    setFileError(problem);
    setFile(problem ? null : f);
    if (!problem) {
      setRemoveCurrentPdf(false);
      setShowPreview(true);
    }
    if (fileInput.current) fileInput.current.value = "";
  };
  const onDrop = (e: DragEvent<HTMLElement>) => {
    e.preventDefault();
    setDragging(false);
    if (!saving) pick(e.dataTransfer.files[0]);
  };

  const onSubmit = async (v: FormValues) => {
    setServerError(null);
    setFileError(null);
    const trimmedUrl = v.video_url.trim();
    const hasPdf = !!file || keepsCurrentPdf;
    const hasUrl = !!trimmedUrl;

    if (!hasPdf && !hasUrl) {
      setFileError("Add a PDF file, a video/resource URL, or both.");
      return;
    }

    try {
      await save.mutateAsync({
        moduleId: module?.id,
        input: {
          title: v.title.trim(),
          material_type: hasPdf ? "PDF" : "VIDEO_LINK",
          file: file ?? undefined,
          video_url: trimmedUrl,
          ...(removeCurrentPdf && !file ? { remove_pdf: true } : {}),
        },
      });
      toast.success(module ? "Module saved" : `Module "${v.title.trim()}" added`);
      if (!module) reset({ title: "", video_url: "" });
      setFile(null);
      setRemoveCurrentPdf(false);
      setFileError(null);
      onSaved?.();
    } catch (e) {
      setServerError((e as ApiError).message);
    }
  };

  return (
    <form id={formId} onSubmit={handleSubmit(onSubmit)} noValidate>
      <fieldset disabled={saving} className="space-y-4">
        {serverError && <Alert variant="destructive"><AlertCircle /><AlertDescription>{serverError}</AlertDescription></Alert>}
        <FormField id={`${formId}-title`} label="Module title" error={errors.title?.message}>
          <Input id={`${formId}-title`} aria-invalid={!!errors.title} {...register("title")} />
        </FormField>

        <div className="space-y-1.5">
          <p className="text-sm font-medium">PDF document <span className="font-normal text-muted-foreground">(optional if adding a link)</span></p>
          <label
            htmlFor={fileInputId}
            onDragOver={(e) => { e.preventDefault(); if (!saving) setDragging(true); }}
            onDragLeave={() => setDragging(false)}
            onDrop={onDrop}
            className={cn(
              "flex cursor-pointer flex-col items-center justify-center gap-1 rounded-md border-2 border-dashed px-4 py-4 text-center text-sm transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring",
              dragging ? "border-primary bg-primary/5" : "border-input hover:bg-accent/50",
              fileError && "border-destructive/60",
              saving && "pointer-events-none opacity-60",
            )}
          >
            <Upload className="size-5 text-muted-foreground" aria-hidden="true" />
            <span><span className="font-medium text-primary">Choose a PDF</span> or drop it here</span>
            <span className="text-xs text-muted-foreground">PDF only, up to {MAX_PDF_MB} MB</span>
            <input id={fileInputId} ref={fileInput} type="file" accept="application/pdf,.pdf" className="sr-only" aria-label="PDF file"
              onChange={(e) => pick(e.target.files?.[0])} />
          </label>
          {file && (
            <div className="space-y-2 rounded-md border bg-muted/40 p-3 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <FileText className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">{file.name}</span>
                <span className="shrink-0 text-xs text-muted-foreground">{formatBytes(file.size)}</span>
                {selectedPreviewUrl && (
                  <>
                    <Button type="button" variant="ghost" size="sm" onClick={() => setShowPreview((p) => !p)}>
                      {showPreview ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
                      {showPreview ? "Hide preview" : "Preview"}
                    </Button>
                    <Button asChild type="button" variant="ghost" size="sm">
                      <a href={selectedPreviewUrl} target="_blank" rel="noopener noreferrer">
                        <ExternalLink aria-hidden="true" /> Open
                      </a>
                    </Button>
                  </>
                )}
                <button type="button" onClick={() => setFile(null)} aria-label={`Remove ${file.name}`} className="rounded p-0.5 text-muted-foreground hover:text-foreground">
                  <X className="size-4" aria-hidden="true" />
                </button>
              </div>
              {showPreview && selectedPreviewUrl && (
                <PdfPreview url={selectedPreviewUrl} title={`Preview of ${file.name}`} />
              )}
            </div>
          )}
          {keepsCurrentPdf && module?.file_name && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs text-muted-foreground">Current: <span className="font-medium text-foreground">{module.file_name}</span></p>
                <div className="flex flex-wrap gap-1">
                  <Button type="button" variant="outline" size="sm" onClick={() => void toggleExistingPreview()} disabled={loadingExistingPreview}>
                    {loadingExistingPreview ? <Loader2 className="animate-spin" aria-hidden="true" /> : existingPreviewUrl ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
                    {loadingExistingPreview ? "Loading…" : existingPreviewUrl ? "Hide preview" : "Preview current PDF"}
                  </Button>
                  <Button type="button" variant="ghost" size="sm" className="text-destructive hover:text-destructive" onClick={() => { setRemoveCurrentPdf(true); setExistingPreviewUrl(null); }}>
                    <X aria-hidden="true" /> Remove PDF
                  </Button>
                </div>
              </div>
              {existingPreviewUrl && <PdfPreview url={existingPreviewUrl} title={module.file_name} />}
            </div>
          )}
          {removeCurrentPdf && !file && (
            <div className="flex items-center justify-between rounded-md border border-dashed px-3 py-2 text-xs text-muted-foreground">
              <span>Current PDF will be removed when you save.</span>
              <button type="button" className="font-medium text-primary hover:underline" onClick={() => setRemoveCurrentPdf(false)}>Undo</button>
            </div>
          )}
          {fileError && <p role="alert" className="text-xs text-destructive">{fileError}</p>}
        </div>

        <FormField
          id={`${formId}-url`}
          label="Video / resource link (optional if uploading a PDF)"
          error={errors.video_url?.message}
          hint="You can add a PDF, a link, or both. Example: https://www.youtube.com/watch?v=…"
        >
          <Input id={`${formId}-url`} type="url" inputMode="url" placeholder="https://" aria-invalid={!!errors.video_url} {...register("video_url")} />
        </FormField>

        {showSubmit && (
          <div className="flex justify-end">
            <Button type="submit" disabled={saving}>
              {saving ? <Loader2 className="animate-spin" aria-hidden="true" /> : <Plus aria-hidden="true" />}
              {saving ? (file ? "Uploading…" : "Saving…") : "Add module"}
            </Button>
          </div>
        )}
      </fieldset>
    </form>
  );
}
