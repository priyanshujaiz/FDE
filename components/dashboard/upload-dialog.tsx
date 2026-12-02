"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Download, FileSpreadsheet, Loader2, Upload, XCircle } from "lucide-react";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { ApiError } from "@/lib/client/api";
import type { BatchView } from "@/lib/client/types";
import { cn } from "@/lib/utils";

const MAX_BYTES = 1024 * 1024;
const TEMPLATE = [
  "source,raw_text,external_id",
  `email,"Hi, I'm Aarav from Northstar Robotics (northstar.ai). Need a workflow integration by next month, budget $12k. aarav@northstar.ai",crm-001`,
  `form,"BUY CHEAP FOLLOWERS NOW CLICK HERE!!!",crm-002`,
  `dm,"looking for help with a billing bug on our account, no email attached",crm-003`,
].join("\n");

type Check = { ok: boolean; message: string; rows?: number };

/** Quick, client-side preview only. The server re-validates everything. */
async function precheck(file: File): Promise<Check> {
  if (!/\.csv$/i.test(file.name)) return { ok: false, message: "Choose a .csv file" };
  if (file.size > MAX_BYTES) return { ok: false, message: "File is larger than 1 MB" };
  const head = await file.slice(0, 64 * 1024).text();
  const firstLine = head.replace(/^﻿/, "").split(/\r?\n/, 1)[0] ?? "";
  const headers = firstLine.split(",").map((h) => h.replace(/^"|"$/g, "").trim().toLowerCase());
  const missing = ["source", "raw_text"].filter((h) => !headers.includes(h));
  if (missing.length) return { ok: false, message: `Missing column${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}` };
  const approxRows = Math.max(0, (await file.text()).split(/\r?\n/).filter((l) => l.trim()).length - 1);
  return { ok: true, message: `Header OK (${headers.filter(Boolean).join(", ")})`, rows: approxRows };
}

export function UploadDialog({ onUploaded }: { onUploaded: (batchId: string) => void }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [check, setCheck] = useState<Check | null>(null);
  const [dragging, setDragging] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);

  const choose = async (f: File | undefined) => {
    setServerError(null);
    if (!f) return;
    setFile(f);
    setCheck(await precheck(f));
  };

  const upload = useMutation({
    mutationFn: async () => {
      const form = new FormData();
      form.append("file", file!);
      const res = await fetch("/api/batches", { method: "POST", body: form });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new ApiError(res.status, data);
      return data as BatchView;
    },
    onSuccess: (b) => {
      qc.invalidateQueries({ queryKey: ["batches"] });
      const queued = b.counts.states.pending ?? 0;
      toast.success(`Uploaded ${b.filename}`, { description: `${queued} row(s) queued${b.counts.states.invalid ? `, ${b.counts.states.invalid} invalid` : ""}.` });
      setOpen(false);
      setFile(null);
      setCheck(null);
      onUploaded(b.batch_id);
    },
    onError: (e) => setServerError(e instanceof ApiError ? (e.body.error ?? "Upload failed") : "Network error, please try again."),
  });

  const downloadTemplate = () => {
    const url = URL.createObjectURL(new Blob([TEMPLATE], { type: "text/csv" }));
    const a = Object.assign(document.createElement("a"), { href: url, download: "leads-template.csv" });
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <Dialog open={open} onOpenChange={(o) => (setOpen(o), o || (setServerError(null), setFile(null), setCheck(null)))}>
      <DialogTrigger asChild>
        <Button variant="outline" size="sm">
          <Upload /> <span className="hidden sm:inline">Upload CSV</span>
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Upload leads from CSV</DialogTitle>
          <DialogDescription>
            Columns <code className="font-mono text-xs">source</code> and <code className="font-mono text-xs">raw_text</code> are required;{" "}
            <code className="font-mono text-xs">external_id</code> is optional. Up to 100 rows, 1 MB, UTF-8.
          </DialogDescription>
        </DialogHeader>

        <button
          type="button"
          onClick={() => input.current?.click()}
          onDragOver={(e) => (e.preventDefault(), setDragging(true))}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            choose(e.dataTransfer.files[0]);
          }}
          className={cn(
            "flex flex-col items-center gap-1.5 rounded-lg border border-dashed px-4 py-8 text-center transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none",
            dragging ? "border-teal-500 bg-teal-50/50" : "bg-zinc-50/60 hover:bg-zinc-50",
          )}
        >
          <FileSpreadsheet className="size-6 text-zinc-400" />
          <span className="text-sm font-medium">{file ? file.name : "Drop a .csv here or click to choose"}</span>
          <span className="text-xs text-muted-foreground">
            {file ? `${(file.size / 1024).toFixed(1)} KB${check?.rows !== undefined ? ` · ~${check.rows} rows` : ""}` : "source, raw_text, external_id"}
          </span>
        </button>
        <input ref={input} type="file" accept=".csv,text/csv" className="hidden" onChange={(e) => choose(e.target.files?.[0])} />

        {check && (
          <p className={cn("flex items-center gap-1.5 text-xs", check.ok ? "text-emerald-700" : "text-destructive")}>
            {check.ok ? <CheckCircle2 className="size-3.5" /> : <XCircle className="size-3.5" />} {check.message}
          </p>
        )}
        {serverError && <p className="rounded-md bg-red-50 px-3 py-2 text-xs text-red-700">{serverError}</p>}

        <DialogFooter className="items-center sm:justify-between">
          <Button variant="ghost" size="sm" onClick={downloadTemplate}>
            <Download /> Template
          </Button>
          <div className="flex gap-2">
            <Button variant="ghost" size="sm" onClick={() => setOpen(false)}>Cancel</Button>
            <Button size="sm" disabled={!file || !check?.ok || upload.isPending} onClick={() => upload.mutate()}>
              {upload.isPending && <Loader2 className="animate-spin" />} Start upload
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
