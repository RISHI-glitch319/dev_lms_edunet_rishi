import { useEffect, useState } from "react";
import { ExternalLink, FileWarning } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "./button";

/** Creates and revokes an object URL for a local File when selected for upload. */
export function useFileObjectUrl(file: File | null): string | null {
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!file) {
      setUrl(null);
      return;
    }
    const nextUrl = URL.createObjectURL(file);
    setUrl(nextUrl);
    return () => {
      URL.revokeObjectURL(nextUrl);
    };
  }, [file]);

  return url;
}

/** Inline PDF preview frame with a browser fallback and "Open in new tab" action. */
export function PdfPreview({
  url,
  title,
  className,
}: {
  url: string;
  title?: string;
  className?: string;
}) {
  return (
    <div className="space-y-2" data-testid="pdf-preview">
      <object
        data={url}
        type="application/pdf"
        aria-label={title ?? "PDF preview"}
        className={cn("h-72 w-full rounded-md border bg-muted", className)}
      >
        <div className="flex flex-col items-center gap-2 rounded-md border border-dashed px-4 py-8 text-center">
          <FileWarning className="size-7 text-muted-foreground" aria-hidden="true" />
          <p className="text-sm font-medium">Inline PDF preview isn&apos;t supported in this browser</p>
          <Button asChild variant="outline" size="sm">
            <a href={url} target="_blank" rel="noopener noreferrer">
              <ExternalLink aria-hidden="true" /> Open in new tab
            </a>
          </Button>
        </div>
      </object>
    </div>
  );
}
