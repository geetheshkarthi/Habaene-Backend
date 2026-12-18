import { useEffect, useRef, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Bold, ChevronDown, ChevronUp, Italic, Underline, X } from "lucide-react";
import { getHomepage, updateHomepage } from "@/lib/api/cms";
import { uploadProductImage } from "@/lib/api/storage";
import { PageHeader } from "@/components/admin/PageHeader";
import { ErrorState, LoadingState } from "@/components/admin/DataStates";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

export const Route = createFileRoute("/_authenticated/admin/cms/studio")({
  head: () => ({ meta: [{ title: "Studio & Community — HABÄNE Admin" }] }),
  component: StudioEditor,
});

interface NotebookPage {
  category: string;
  title: string;
  /** limited HTML: b, i, u, br only */
  body: string;
  note: string;
  image: string;
  link: string;
}
interface Studio {
  notebook: NotebookPage[];
  poll: { question: string; options: { id: string; label: string }[] };
  social: { platform: string; url: string }[];
  reels: string[];
  donate_url: string;
}

const uid = () => Math.random().toString(36).slice(2, 9);
const EMPTY: Studio = {
  notebook: [],
  poll: {
    question: "Which principle should we never compromise on?",
    options: ["Repairability", "Material Quality", "Lifetime Durability", "Sustainability", "Simplicity", "Lightweight"].map((l) => ({ id: uid(), label: l })),
  },
  social: [
    { platform: "Instagram", url: "" },
    { platform: "TikTok", url: "" },
    { platform: "LinkedIn", url: "" },
    { platform: "YouTube", url: "" },
  ],
  reels: [],
  donate_url: "",
};

function Section({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }) {
  return (
    <section className="space-y-4 rounded-lg border border-border bg-card p-6">
      <div>
        <h2 className="text-sm font-semibold">{title}</h2>
        {hint && <p className="mt-1 text-xs text-muted-foreground">{hint}</p>}
      </div>
      {children}
    </section>
  );
}

/** Small rich-text editor (bold / italic / underline) saving limited HTML. */
function RichText({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (ref.current && ref.current.innerHTML !== value) ref.current.innerHTML = value;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const cmd = (c: string) => {
    document.execCommand(c);
    onChange(ref.current?.innerHTML ?? "");
  };
  return (
    <div className="rounded-md border border-border">
      <div className="flex gap-1 border-b border-border p-1">
        {[["bold", Bold], ["italic", Italic], ["underline", Underline]].map(([c, Icon]) => {
          const I = Icon as typeof Bold;
          return (
            <Button key={c as string} type="button" size="sm" variant="ghost" onMouseDown={(e) => e.preventDefault()} onClick={() => cmd(c as string)}>
              <I className="h-3.5 w-3.5" />
            </Button>
          );
        })}
      </div>
      <div ref={ref} contentEditable suppressContentEditableWarning className="min-h-[90px] p-3 text-sm outline-none" onInput={() => onChange(ref.current?.innerHTML ?? "")} />
    </div>
  );
}

function StudioEditor() {
  const qc = useQueryClient();
  const [form, setForm] = useState<Studio>(EMPTY);
  const homepage = useQuery({ queryKey: ["cms", "homepage"], queryFn: getHomepage });

  useEffect(() => {
    const s = (homepage.data as unknown as { studio?: Partial<Studio> } | undefined)?.studio;
    if (s) setForm({ ...EMPTY, ...s, poll: { ...EMPTY.poll, ...(s.poll ?? {}) } });
  }, [homepage.data]);

  const save = useMutation({
    mutationFn: () => updateHomepage({ studio: form } as never),
    onSuccess: () => {
      toast.success("Saved — the homepage is updated");
      qc.invalidateQueries({ queryKey: ["cms", "homepage"] });
    },
    onError: (e: Error) =>
      toast.error(/studio/i.test(e.message) ? "Database isn't ready — run the studio_poll migration first." : e.message),
  });

  if (homepage.isLoading) return <LoadingState />;
  if (homepage.error) return <ErrorState error={homepage.error} onRetry={() => homepage.refetch()} />;

  const setPage = (i: number, patch: Partial<NotebookPage>) =>
    setForm((f) => ({ ...f, notebook: f.notebook.map((p, j) => (j === i ? { ...p, ...patch } : p)) }));
  const movePage = (i: number, d: -1 | 1) =>
    setForm((f) => {
      const n = [...f.notebook];
      const j = i + d;
      if (j < 0 || j >= n.length) return f;
      [n[i], n[j]] = [n[j]!, n[i]!];
      return { ...f, notebook: n };
    });
  async function upload(i: number, file?: File) {
    if (!file) return;
    try {
      const path = await uploadProductImage(file, { productSlug: "studio" });
      setPage(i, { image: path });
      toast.success("Image uploaded");
    } catch (e) {
      toast.error((e as Error).message);
    }
  }

  return (
    <div className="space-y-6">
      <PageHeader title="Studio & Community" description="Notebook pages, community poll, social links and the support button on the homepage." />

      <Section title="Notebook pages" hint="Shown in the 'What we are thinking about' book. Each page: category, title, text, handwritten note and a small photo.">
        {form.notebook.map((p, i) => (
          <div key={i} className="space-y-3 rounded-md border border-border p-4">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold">Page {String(i + 1).padStart(2, "0")}</span>
              <div className="flex gap-1">
                <Button size="sm" variant="ghost" onClick={() => movePage(i, -1)}><ChevronUp className="h-4 w-4" /></Button>
                <Button size="sm" variant="ghost" onClick={() => movePage(i, 1)}><ChevronDown className="h-4 w-4" /></Button>
                <Button size="sm" variant="ghost" onClick={() => setForm((f) => ({ ...f, notebook: f.notebook.filter((_, j) => j !== i) }))}><X className="h-4 w-4" /></Button>
              </div>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div><Label>Category</Label><Input value={p.category} onChange={(e) => setPage(i, { category: e.target.value })} placeholder="DESIGN" /></div>
              <div><Label>Read-more link</Label><Input value={p.link} onChange={(e) => setPage(i, { link: e.target.value })} placeholder="blog.html" /></div>
            </div>
            <div><Label>Title</Label><Input value={p.title} onChange={(e) => setPage(i, { title: e.target.value })} /></div>
            <div><Label>Text</Label><RichText value={p.body} onChange={(v) => setPage(i, { body: v })} /></div>
            <div><Label>Handwritten note</Label><Input value={p.note} onChange={(e) => setPage(i, { note: e.target.value })} placeholder="Built to be repaired, not replaced." /></div>
            <div className="flex items-center gap-3">
              <div className="flex-1"><Label>Small photo</Label><Input type="file" accept="image/*" onChange={(e) => upload(i, e.target.files?.[0])} /></div>
              {p.image && <span className="text-xs text-muted-foreground">{p.image}</span>}
            </div>
          </div>
        ))}
        <Button variant="outline" onClick={() => setForm((f) => ({ ...f, notebook: [...f.notebook, { category: "", title: "", body: "", note: "", image: "", link: "blog.html" }] }))}>
          + Add page
        </Button>
      </Section>

      <Section title="Community poll" hint="Customers must be logged in to vote — one vote each.">
        <div><Label>Question</Label><Input value={form.poll.question} onChange={(e) => setForm((f) => ({ ...f, poll: { ...f.poll, question: e.target.value } }))} /></div>
        {form.poll.options.map((o, i) => (
          <div key={o.id} className="flex gap-2">
            <Input value={o.label} onChange={(e) => setForm((f) => ({ ...f, poll: { ...f.poll, options: f.poll.options.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)) } }))} />
            <Button variant="ghost" size="sm" onClick={() => setForm((f) => ({ ...f, poll: { ...f.poll, options: f.poll.options.filter((_, j) => j !== i) } }))}><X className="h-4 w-4" /></Button>
          </div>
        ))}
        <Button variant="outline" onClick={() => setForm((f) => ({ ...f, poll: { ...f.poll, options: [...f.poll.options, { id: uid(), label: "" }] } }))}>+ Add option</Button>
      </Section>

      <Section title="Social links & reels" hint="Social buttons shown in 'Stay inside the movement'. Reels: paste Instagram / TikTok / YouTube post URLs.">
        {form.social.map((s, i) => (
          <div key={i} className="grid gap-2 sm:grid-cols-[160px_1fr]">
            <Input value={s.platform} onChange={(e) => setForm((f) => ({ ...f, social: f.social.map((x, j) => (j === i ? { ...x, platform: e.target.value } : x)) }))} />
            <Input value={s.url} placeholder="https://" onChange={(e) => setForm((f) => ({ ...f, social: f.social.map((x, j) => (j === i ? { ...x, url: e.target.value } : x)) }))} />
          </div>
        ))}
        <div><Label>Reel URLs (one per line)</Label>
          <textarea className="min-h-[90px] w-full rounded-md border border-border bg-background p-2 text-sm" value={form.reels.join("\n")} onChange={(e) => setForm((f) => ({ ...f, reels: e.target.value.split("\n").map((x) => x.trim()).filter(Boolean) }))} />
        </div>
        <div><Label>Donate / support link</Label><Input value={form.donate_url} placeholder="https://" onChange={(e) => setForm((f) => ({ ...f, donate_url: e.target.value }))} /></div>
      </Section>

      <Button onClick={() => save.mutate()} disabled={save.isPending}>{save.isPending ? "Saving…" : "Save"}</Button>
    </div>
  );
}
