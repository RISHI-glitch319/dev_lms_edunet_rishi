import { useEffect, useState } from "react";
import { Download, ExternalLink, Eye, EyeOff, FileText, GitBranch, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { fetchPdfObjectUrl } from "@/api/client";
import { downloadSubmissionFile, explainProjectError, openSubmissionPdf } from "@/api/projects";
import type { ProjectMode, ProjectRules, ReviewStatus, SubmissionVersion } from "@/types/projects";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { PdfPreview } from "@/components/ui/pdf-preview";
import { InfoList } from "@/components/learning/shared";

// ---------- review status (server value only) ----------
const STATUS: Record<ReviewStatus, { label: string; variant: "default" | "success" | "warning" | "muted" | "destructive" }> = {
  SUBMITTED: { label: "Submitted", variant: "default" },
  UNDER_REVIEW: { label: "Under review", variant: "muted" },
  NEEDS_CHANGES: { label: "Needs changes", variant: "warning" },
  APPROVED: { label: "Approved", variant: "success" },
};
export const REVIEW_STATUSES = Object.keys(STATUS) as ReviewStatus[];
export const reviewLabel = (s: ReviewStatus) => STATUS[s]?.label ?? "—";

export function ReviewStatusBadge({ status }: { status: ReviewStatus | null | undefined }) {
  const s = status ? STATUS[status] : null;
  return s ? <Badge variant={s.variant} data-testid="review-status">{s.label}</Badge> : <span data-testid="review-status">—</span>;
}

// ---------- program rules (read-only) ----------
export const MODE_LABEL: Record<ProjectMode, string> = { SOLO: "Solo", TEAM: "Team", BOTH: "Solo or Team" };

/** The program's project rules. Set by the program; nobody edits them on the Epic 4 screens. */
export function ProgramRulesPanel({ rules, note = true }: { rules: ProjectRules | null | undefined; note?: boolean }) {
  if (!rules) return <p className="text-sm text-muted-foreground">The program's project rules aren't available.</p>;
  return (
    <div className="space-y-2" data-testid="program-rules">
      <InfoList
        items={[
          ["Project mode", <span data-testid="rule-mode">{MODE_LABEL[rules.project_mode]}</span>],
          ["Max team size", <span data-testid="rule-team-size">{rules.project_mode === "SOLO" || rules.max_team_size == null ? "—" : `${rules.max_team_size} members, including the leader`}</span>],
          ["Project required", <span data-testid="rule-required">{rules.project_required ? "Yes" : "No"}</span>],
        ]}
      />
      {note && <p className="text-xs text-muted-foreground">Set by the program — contact the Super Admin to change.</p>}
    </div>
  );
}

// ---------- dates ----------
const dtFmt = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" });
export const formatDateTime = (iso: string | null | undefined) => {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : dtFmt.format(d);
};

/** "Due in 3 days" / "Due in 5 hours" / "Due in 20 minutes" / "Deadline passed". Display only: the server decides. */
export function dueText(iso: string | null | undefined, now = Date.now()) {
  if (!iso) return null;
  const ms = Date.parse(iso) - now;
  if (!Number.isFinite(ms)) return null;
  if (ms <= 0) return "Deadline passed";
  const min = Math.floor(ms / 60_000);
  if (min < 60) return `Due in ${Math.max(1, min)} ${min === 1 ? "minute" : "minutes"}`;
  const h = Math.floor(min / 60);
  if (h < 48) return `Due in ${h} ${h === 1 ? "hour" : "hours"}`;
  const d = Math.floor(h / 24);
  return `Due in ${d} days`;
}

/** Local "YYYY-MM-DDTHH:mm" for a datetime-local input. */
export function toLocalInput(iso: string | null | undefined) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

export const formatBytes = (n: number) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / (1024 * 1024)).toFixed(1)} MB`);
export const fileExt = (name: string | null | undefined) => (name?.split(".").pop() ?? "").toLowerCase();
export const submittedByName = (v: SubmissionVersion & { submitted_by_name?: string | null }) =>
  v.submitted_by_name
    ? v.submitted_by_name
    : !v.submitted_by || typeof v.submitted_by === "number"
      ? null
      : typeof v.submitted_by === "string"
        ? v.submitted_by
        : v.submitted_by.full_name;

// ---------- file and repo links ----------
/** File name + Download (through the API client, with the login token); PDFs can also open in a new tab. */
export function SubmissionFile({ name, url }: { name: string; url: string | null | undefined }) {
  const [busy, setBusy] = useState<"download" | "open" | "preview" | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);

  useEffect(() => () => {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
  }, [previewUrl]);

  const run = async (kind: "download" | "open") => {
    if (!url || busy) return;
    setBusy(kind);
    try {
      if (kind === "download") await downloadSubmissionFile(url, name);
      else await openSubmissionPdf(url);
    } catch (e) {
      toast.error("Couldn't open the file", { description: explainProjectError(e).message });
    } finally {
      setBusy(null);
    }
  };

  const togglePreview = async () => {
    if (previewUrl) {
      URL.revokeObjectURL(previewUrl);
      setPreviewUrl(null);
      return;
    }
    if (!url || busy) return;
    setBusy("preview");
    try {
      const nextUrl = await fetchPdfObjectUrl(url);
      setPreviewUrl(nextUrl);
    } catch (e) {
      toast.error("Couldn't preview the PDF", { description: explainProjectError(e).message });
    } finally {
      setBusy(null);
    }
  };

  const ext = fileExt(name);
  return (
    <div className="space-y-2" data-testid="submission-file">
      <div className="flex flex-wrap items-center gap-2">
        <FileText className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="min-w-0 break-all font-medium">{name}</span>
        {ext && <Badge variant="muted" className="uppercase">.{ext}</Badge>}
        {url && (
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="outline" onClick={() => run("download")} disabled={!!busy} aria-label={`Download ${name}`}>
              {busy === "download" ? <Loader2 className="animate-spin" aria-hidden="true" /> : <Download aria-hidden="true" />} Download
            </Button>
            {ext === "pdf" && (
              <>
                <Button type="button" size="sm" variant="outline" onClick={() => void togglePreview()} disabled={!!busy} aria-label={`${previewUrl ? "Hide preview for" : "Preview"} ${name}`}>
                  {busy === "preview" ? <Loader2 className="animate-spin" aria-hidden="true" /> : previewUrl ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
                  {previewUrl ? "Hide preview" : "Preview"}
                </Button>
                <Button type="button" size="sm" variant="ghost" onClick={() => run("open")} disabled={!!busy} aria-label={`Open ${name} in a new tab`}>
                  {busy === "open" ? <Loader2 className="animate-spin" aria-hidden="true" /> : <ExternalLink aria-hidden="true" />} Open
                </Button>
              </>
            )}
          </div>
        )}
      </div>
      {previewUrl && <PdfPreview url={previewUrl} title={name} className="h-96" />}
    </div>
  );
}

export function RepoLink({ url }: { url: string }) {
  return (
    <a href={url} target="_blank" rel="noopener noreferrer" className="inline-flex min-w-0 items-center gap-1.5 break-all text-primary underline-offset-4 hover:underline" data-testid="submission-repo">
      <GitBranch className="size-4 shrink-0" aria-hidden="true" /> {url.replace(/^https:\/\//, "")}
      <ExternalLink className="size-3.5 shrink-0" aria-hidden="true" /><span className="sr-only">(opens in a new tab)</span>
    </a>
  );
}

/** What was submitted: the file(s) and/or the GitHub link. */
export function SubmissionContent({ v }: { v: SubmissionVersion }) {
  const files = Array.isArray(v.files) && v.files.length > 0
    ? v.files.filter((f) => !!f.original_name).map((f) => ({ name: f.original_name!, url: f.download_url }))
    : v.file_name
      ? [{ name: v.file_name, url: v.file_url }]
      : [];
  const repo = v.repo_url ?? v.github_url ?? null;
  if (!files.length && !repo) return <span className="text-muted-foreground">—</span>;
  return (
    <div className="space-y-2">
      {files.map((f, idx) => <SubmissionFile key={`${f.name}-${idx}`} name={f.name} url={f.url} />)}
      {repo && <RepoLink url={repo} />}
    </div>
  );
}

/** The server's score exactly as sent (no rounding). */
const scoreText = (n: number | null | undefined) => (typeof n === "number" ? `${n} / 100` : "—");
export { scoreText };

/** Earlier versions with their reviews, newest first. */
export function SubmissionHistory({ history }: { history: SubmissionVersion[] | null | undefined }) {
  const list = [...(history ?? [])].sort((a, z) => z.version - a.version);
  if (!list.length) return null;
  return (
    <section aria-labelledby="history-title" className="space-y-2">
      <h3 id="history-title" className="text-sm font-semibold">Earlier versions</h3>
      <ol className="space-y-2" data-testid="submission-history">
        {list.map((h) => (
          <li key={String(h.id)} className="space-y-1.5 rounded-md border p-3 text-sm" data-testid="history-item">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium">Version {h.version}</span>
              <ReviewStatusBadge status={h.status} />
              <span className="text-muted-foreground">{formatDateTime(h.submitted_at)}</span>
              {typeof h.score === "number" && <span className="text-muted-foreground" data-testid="history-score">Score {scoreText(h.score)}</span>}
            </div>
            <SubmissionContent v={h} />
            {h.feedback && <p className="whitespace-pre-line break-words rounded bg-muted/60 p-2" data-testid="history-feedback">{h.feedback}</p>}
          </li>
        ))}
      </ol>
    </section>
  );
}
