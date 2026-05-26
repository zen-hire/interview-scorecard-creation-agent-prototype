// SPEC.md §4 Phase 1 — entry-point picker. V1 prototype: only "chat" is enabled.
// Template and Upload show as disabled with a "Coming in V2" badge.

interface Props {
  onChooseChat: () => void;
  onChooseUpload: () => void;
  busy: boolean;
  brandColor: string;
  onBrandColorChange: (hex: string) => void;
}

export function SetupModePicker({ onChooseChat, onChooseUpload, busy, brandColor, onBrandColorChange }: Props) {
  return (
    <div className="flex flex-col items-center justify-center pt-8 pb-20 animate-fade-in w-full max-w-5xl mx-auto">
      <div className="text-center mb-12">
        <h1 className="text-4xl md:text-5xl font-bold tracking-tight text-slate-800 mb-4 leading-tight">
          How would you like to set up this interview scorecard?
        </h1>
        <p className="text-lg text-slate-500">
          Choose a starting point to generate your structured interview.
        </p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-6 w-full">
        <button
          onClick={onChooseChat}
          disabled={busy}
          className="text-left p-8 rounded-3xl border-2 border-zen-primary bg-zen-primary/5 hover:bg-zen-primary/10 transition-all group flex flex-col items-center text-center shadow-sm disabled:opacity-60 disabled:cursor-wait"
        >
          <div className="w-16 h-16 rounded-2xl bg-zen-primary text-white flex items-center justify-center mb-6 shadow-md group-hover:scale-110 transition-transform">
            <iconify-icon icon="lucide:bot" class="text-3xl"></iconify-icon>
          </div>
          <h3 className="text-xl font-semibold text-zen-dark mb-2">
            {busy ? "Starting…" : "Chat with AI"}
          </h3>
          <p className="text-slate-500 text-sm">
            Have a quick conversation to define the perfect candidate profile.
          </p>
        </button>

        <DisabledCard
          icon="lucide:briefcase"
          title="Use Predefined"
          description="Select from our library of optimized job templates."
        />

        <button
          onClick={onChooseUpload}
          disabled={busy}
          className="text-left p-8 rounded-3xl border border-slate-200 bg-white hover:border-zen-primary hover:bg-zen-accent transition-all group flex flex-col items-center text-center shadow-sm hover:shadow-md disabled:opacity-60 disabled:cursor-not-allowed"
        >
          <div className="w-16 h-16 rounded-2xl bg-slate-100 text-slate-600 flex items-center justify-center mb-6 group-hover:text-zen-primary group-hover:bg-zen-primary/10 group-hover:scale-110 transition-all">
            <iconify-icon icon="lucide:upload-cloud" class="text-3xl"></iconify-icon>
          </div>
          <h3 className="text-xl font-semibold text-zen-dark mb-2">Upload JD</h3>
          <p className="text-slate-500 text-sm">
            Drop a PDF, DOCX, or paste text — we'll extract the fields.
          </p>
        </button>
      </div>

      {/* Brand color picker — stand-in for the per-company branding hook.
          Pick a color, and every primary/accent/text-on-tint surface in the
          workspace (chat bubbles, chips, pills, buttons, progress bar) is
          re-tinted accordingly. */}
      <div className="mt-10 inline-flex items-center gap-3 bg-white border border-zen-border rounded-full px-4 py-2 shadow-sm">
        <iconify-icon icon="lucide:palette" class="text-zen-primary text-base"></iconify-icon>
        <label htmlFor="brand-color" className="text-sm font-medium text-slate-700">
          Brand color
        </label>
        <input
          id="brand-color"
          type="color"
          value={brandColor}
          onChange={(e) => onBrandColorChange(e.target.value)}
          className="w-7 h-7 rounded-full border border-zen-border cursor-pointer p-0 overflow-hidden"
          style={{ background: brandColor }}
          title="Pick a brand color to retint the UI"
        />
        <span className="text-xs text-slate-400 font-mono uppercase">{brandColor}</span>
      </div>
    </div>
  );
}

function DisabledCard({
  icon,
  title,
  description,
}: {
  icon: string;
  title: string;
  description: string;
}) {
  return (
    <div className="relative text-left p-8 rounded-3xl border border-slate-200 bg-white opacity-70 cursor-not-allowed flex flex-col items-center text-center shadow-sm">
      <span className="absolute top-3 right-3 text-[10px] font-semibold uppercase tracking-wider bg-slate-100 text-slate-500 px-2 py-1 rounded-full">
        Coming in V2
      </span>
      <div className="w-16 h-16 rounded-2xl bg-slate-100 text-slate-600 flex items-center justify-center mb-6">
        <iconify-icon icon={icon} class="text-3xl"></iconify-icon>
      </div>
      <h3 className="text-xl font-semibold text-zen-dark mb-2">{title}</h3>
      <p className="text-slate-500 text-sm">{description}</p>
    </div>
  );
}

// Iconify is loaded via <script> in index.html; declare the custom element for TSX.
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace JSX {
    interface IntrinsicElements {
      "iconify-icon": React.DetailedHTMLProps<
        React.HTMLAttributes<HTMLElement> & { icon: string; class?: string },
        HTMLElement
      >;
    }
  }
}
