import { useCallback, useEffect, useState, type DragEvent } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { ArrowDown, ArrowUp, Download, ExternalLink, Eye, FileText, GripVertical, Loader2, Pencil, Rocket, Trash2, Video } from "lucide-react";
import { toast } from "sonner";
import { useCourse, useDeleteCourse, useDeleteModule, usePublishCourse, useReorderModules } from "@/api/admin";
import { fetchPdfObjectUrl, type ApiError } from "@/api/client";
import type { CourseModule, EntityId } from "@/types/admin";
import { cn } from "@/lib/utils";
import { ConfirmActionDialog } from "@/components/admin/ConfirmActionDialog";
import { FormDialog } from "@/components/admin/FormDialog";
import { PageHeader } from "@/components/layout/PageHeader";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { PdfPreview } from "@/components/ui/pdf-preview";
import { EmptyState, ErrorState, LoadingState } from "@/components/ui/states";
import { CourseDetailsDialog } from "./CourseDetailsDialog";
import { PublishBadge } from "./CourseListPage";
import { ModuleForm, formatBytes } from "./ModuleForm";

type Confirm = { kind: "publish" } | { kind: "delete-course" } | { kind: "delete-module"; module: CourseModule } | null;

/**
 * ELAM-12 · T11 — Course Builder at /admin/courses/:id.
 * ELAM-127 builder (modules in order, drag-and-drop and arrow reordering), ELAM-128 material upload,
 * ELAM-129 editing, ELAM-130 delete and publish.
 */
export function CourseBuilderPage() {
  const { id = "" } = useParams();
  const navigate = useNavigate();
  const { data: course, isLoading, isError, error, refetch } = useCourse(id);
  const publish = usePublishCourse();
  const deleteCourse = useDeleteCourse();
  const deleteModule = useDeleteModule(id);
  const reorder = useReorderModules(id);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [editing, setEditing] = useState<CourseModule | null>(null);
  const [previewing, setPreviewing] = useState<CourseModule | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [editState, setEditState] = useState({ dirty: false, saving: false });
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [overId, setOverId] = useState<string | null>(null);
  const onEditState = useCallback((s: { dirty: boolean; saving: boolean }) => setEditState(s), []);

  useEffect(() => {
    if (!previewing) {
      setPreviewUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return null;
      });
      setPreviewError(null);
      return;
    }
    let active = true;
    setPreviewLoading(true);
    setPreviewError(null);
    void fetchPdfObjectUrl(previewing.material_url)
      .then((url) => {
        if (!active) {
          URL.revokeObjectURL(url);
          return;
        }
        setPreviewUrl((prev) => {
          if (prev) URL.revokeObjectURL(prev);
          return url;
        });
      })
      .catch((e) => {
        if (active) setPreviewError((e as ApiError).message || "Couldn't load this PDF.");
      })
      .finally(() => {
        if (active) setPreviewLoading(false);
      });
    return () => { active = false; };
  }, [previewing]);

  if (isLoading) return <LoadingState label="Loading course…" />;
  if (isError || !course) {
    const notFound = (error as ApiError | null)?.status === 404;
    return (
      <Card>
        <ErrorState
          title={notFound ? "Course not found" : "Couldn't load this course"}
          message={notFound ? "It may have been deleted." : error?.message}
          onRetry={notFound ? undefined : () => refetch()}
        />
        {notFound && <div className="pb-8 text-center"><Button asChild variant="outline"><Link to="/admin/courses">Go to courses</Link></Button></div>}
      </Card>
    );
  }

  const modules = [...course.modules].sort((a, b) => a.sequence_order - b.sequence_order);
  const noModules = modules.length === 0;

  const move = (fromId: EntityId, toIndex: number) => {
    const ids = modules.map((m) => m.id);
    const from = ids.findIndex((x) => String(x) === String(fromId));
    if (from < 0 || toIndex < 0 || toIndex >= ids.length || from === toIndex) return;
    const [moved] = ids.splice(from, 1);
    ids.splice(toIndex, 0, moved);
    reorder.mutate(ids, {
      onSuccess: () => toast.success("Module order saved"),
      onError: (e) => toast.error(`Couldn't save the new order. ${(e as ApiError).message}`),
    });
  };

  const onDrop = (e: DragEvent<HTMLLIElement>, toIndex: number) => {
    e.preventDefault();
    const from = e.dataTransfer.getData("text/plain");
    setDragId(null);
    setOverId(null);
    if (from) move(from, toIndex);
  };

  return (
    <div>
      <PageHeader
        title={course.title}
        meta={<>{course.course_code && <span className="font-mono text-xs text-muted-foreground">{course.course_code}</span>}<PublishBadge published={course.is_published} /><span className="text-sm text-muted-foreground">{modules.length} {modules.length === 1 ? "module" : "modules"}</span></>}
        description={course.description || undefined}
        actions={
          <>
            <Button variant="outline" onClick={() => setDetailsOpen(true)}><Pencil aria-hidden="true" /> Edit details</Button>
            <Button variant="outline" onClick={() => setConfirm({ kind: "delete-course" })}><Trash2 aria-hidden="true" /> Delete course</Button>
            {!course.is_published && (
              <Button onClick={() => setConfirm({ kind: "publish" })} disabled={noModules} aria-describedby={noModules ? "publish-hint" : undefined}
                title={noModules ? "Add at least one module before publishing" : undefined}>
                <Rocket aria-hidden="true" /> Publish
              </Button>
            )}
          </>
        }
      />
      {!course.is_published && noModules && (
        <p id="publish-hint" className="-mt-3 mb-4 text-sm text-muted-foreground">Add at least one module before publishing.</p>
      )}

      <div className="grid grid-cols-[minmax(0,1fr)] gap-5 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-base">Modules</CardTitle>
            <CardDescription>Students see them in this order. Drag to reorder, or use the arrows.</CardDescription>
          </CardHeader>
          <CardContent className="px-3 sm:px-6">
            {noModules ? (
              <EmptyState title="No modules yet" description="Add a PDF or a video link to start building this course." />
            ) : (
              <ol className="space-y-2" aria-label="Course modules">
                {modules.map((m, i) => {
                  const key = String(m.id);
                  return (
                    <li
                      key={key}
                      draggable={!reorder.isPending}
                      onDragStart={(e) => { e.dataTransfer.setData("text/plain", key); e.dataTransfer.effectAllowed = "move"; setDragId(key); }}
                      onDragEnd={() => { setDragId(null); setOverId(null); }}
                      onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = "move"; if (overId !== key) setOverId(key); }}
                      onDrop={(e) => onDrop(e, i)}
                      data-testid="module-row"
                      className={cn(
                        "flex items-center gap-2 rounded-md border bg-background p-2 transition-colors sm:gap-3",
                        dragId === key && "opacity-50",
                        overId === key && dragId !== key && "border-primary ring-1 ring-primary",
                      )}
                    >
                      <GripVertical className="hidden size-4 shrink-0 cursor-grab text-muted-foreground sm:block" aria-hidden="true" />
                      <span className="w-5 shrink-0 text-center text-xs tabular-nums text-muted-foreground">{i + 1}</span>
                      {m.material_type === "PDF"
                        ? <FileText className="size-5 shrink-0 text-primary" aria-hidden="true" />
                        : <Video className="size-5 shrink-0 text-primary" aria-hidden="true" />}
                      <div className="min-w-0 flex-1">
                        <div className="line-clamp-2 break-words text-sm font-medium" title={m.title}>{m.title}</div>
                        <div className="truncate text-xs text-muted-foreground">
                          {m.material_type === "PDF"
                            ? `${m.file_name ?? "PDF"}${m.file_size ? ` · ${formatBytes(m.file_size)}` : ""}${m.video_url ? ` · ${m.video_url}` : ""}`
                            : m.material_url}
                        </div>
                      </div>
                      <Badge variant="muted" className="hidden sm:inline-flex">
                        {m.material_type === "PDF" ? (m.video_url ? "PDF + Video" : "PDF") : "Video"}
                      </Badge>
                      <div className="flex shrink-0 items-center">
                        {m.material_type === "PDF" && (
                          <Button variant="ghost" size="icon" className="size-8" aria-label={`Preview ${m.title}`} title="Preview PDF" onClick={() => setPreviewing(m)}>
                            <Eye aria-hidden="true" />
                          </Button>
                        )}
                        <Button variant="ghost" size="icon" className="size-8" aria-label={`Move ${m.title} up`} disabled={i === 0 || reorder.isPending} onClick={() => move(m.id, i - 1)}>
                          <ArrowUp aria-hidden="true" />
                        </Button>
                        <Button variant="ghost" size="icon" className="size-8" aria-label={`Move ${m.title} down`} disabled={i === modules.length - 1 || reorder.isPending} onClick={() => move(m.id, i + 1)}>
                          <ArrowDown aria-hidden="true" />
                        </Button>
                        <Button variant="ghost" size="icon" className="size-8" aria-label={`Edit ${m.title}`} onClick={() => setEditing(m)}>
                          <Pencil aria-hidden="true" />
                        </Button>
                        <Button variant="ghost" size="icon" className="size-8 hover:text-destructive" aria-label={`Delete ${m.title}`} onClick={() => setConfirm({ kind: "delete-module", module: m })}>
                          <Trash2 aria-hidden="true" />
                        </Button>
                      </div>
                    </li>
                  );
                })}
              </ol>
            )}
          </CardContent>
        </Card>

        <Card className="self-start">
          <CardHeader className="pb-3">
            <CardTitle className="text-base">Add a module</CardTitle>
            <CardDescription>Upload a PDF, link a video/resource URL, or include both in one module.</CardDescription>
          </CardHeader>
          <CardContent>
            <ModuleForm courseId={course.id} formId="add-module" />
          </CardContent>
        </Card>
      </div>

      <CourseDetailsDialog open={detailsOpen} onOpenChange={setDetailsOpen} course={course} />

      <FormDialog
        open={!!editing}
        onOpenChange={(o) => { if (!o) setEditing(null); }}
        title="Edit module"
        description="Change the title or the material. This doesn't change whether the course is published."
        formId="edit-module"
        submitLabel="Save module"
        dirty={editState.dirty}
        saving={editState.saving}
      >
        {editing && (
          <div className="pb-2">
            <ModuleForm key={String(editing.id)} courseId={course.id} module={editing} formId="edit-module" showSubmit={false}
              onStateChange={onEditState} onSaved={() => setEditing(null)} />
          </div>
        )}
      </FormDialog>

      {confirm?.kind === "publish" && (
        <ConfirmActionDialog
          open
          onOpenChange={(o) => { if (!o) setConfirm(null); }}
          entityLabel="course"
          title={`Publish "${course.title}"?`}
          confirmLabel="Publish course"
          successMessage={`"${course.title}" is published`}
          description={<p>Published courses can be picked for new batches. Check that the {modules.length} modules are complete and in the right order.</p>}
          onConfirm={() => publish.mutateAsync(course.id)}
        />
      )}
      {confirm?.kind === "delete-course" && (
        <ConfirmActionDialog
          open
          onOpenChange={(o) => { if (!o) setConfirm(null); }}
          entityLabel="course"
          title={`Delete "${course.title}"?`}
          tone="destructive"
          confirmLabel="Delete course"
          successMessage={`"${course.title}" deleted`}
          description={<p>This removes the course and all its modules. A course that any batch uses can't be deleted.</p>}
          onConfirm={async () => { await deleteCourse.mutateAsync(course.id); navigate("/admin/courses", { replace: true }); }}
        />
      )}
      {confirm?.kind === "delete-module" && (
        <ConfirmActionDialog
          open
          onOpenChange={(o) => { if (!o) setConfirm(null); }}
          entityLabel="module"
          title={`Delete "${confirm.module.title}"?`}
          tone="destructive"
          confirmLabel="Delete module"
          successMessage={`"${confirm.module.title}" deleted`}
          description={<p>The module is removed and the others move up. A module that students have started can't be deleted.</p>}
          onConfirm={() => deleteModule.mutateAsync(confirm.module.id)}
        />
      )}

      <Dialog open={!!previewing} onOpenChange={(o) => { if (!o) setPreviewing(null); }}>
        <DialogContent className="max-w-4xl">
          <DialogHeader>
            <DialogTitle>{previewing?.title ?? "PDF Preview"}</DialogTitle>
            <DialogDescription>{previewing?.file_name ?? "Uploaded PDF module"}</DialogDescription>
          </DialogHeader>
          <DialogBody>
            {previewLoading ? (
              <div className="flex h-80 items-center justify-center gap-2 rounded-md border text-sm text-muted-foreground">
                <Loader2 className="size-4 animate-spin" aria-hidden="true" /> Loading PDF…
              </div>
            ) : previewError ? (
              <ErrorState title="Couldn't load PDF preview" message={previewError} />
            ) : previewUrl ? (
              <PdfPreview url={previewUrl} title={previewing?.title} className="h-[70vh]" />
            ) : null}
          </DialogBody>
          <DialogFooter>
            {previewUrl && (
              <>
                <Button asChild variant="outline">
                  <a href={previewUrl} target="_blank" rel="noopener noreferrer">
                    <ExternalLink aria-hidden="true" /> Open in new tab
                  </a>
                </Button>
                <Button asChild variant="outline">
                  <a href={previewUrl} download={previewing?.file_name ?? "module.pdf"}>
                    <Download aria-hidden="true" /> Download
                  </a>
                </Button>
              </>
            )}
            <Button variant="outline" onClick={() => setPreviewing(null)}>Close</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
