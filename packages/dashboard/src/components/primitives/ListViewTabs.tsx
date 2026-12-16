export type ListView = 'current' | 'ended' | 'all';

const VIEWS: readonly { readonly id: ListView; readonly label: string }[] = [
  { id: 'current', label: 'Current' },
  { id: 'ended', label: 'Ended' },
  { id: 'all', label: 'All' },
];

export function inListView(ended: boolean, view: ListView): boolean {
  return view === 'all' || (view === 'ended') === ended;
}

export function ListViewTabs({
  view,
  counts,
  onChange,
}: {
  readonly view: ListView;
  readonly counts: Readonly<Record<ListView, number>>;
  readonly onChange: (view: ListView) => void;
}) {
  return (
    <div role="tablist" aria-label="Show" style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
      {VIEWS.map((option) => {
        const on = view === option.id;
        return (
          <button
            key={option.id}
            type="button"
            role="tab"
            aria-selected={on}
            onClick={() => onChange(option.id)}
            style={{
              cursor: 'pointer',
              fontSize: 11.5,
              padding: '6px 11px',
              borderRadius: 'var(--r-md)',
              border: '1px solid var(--line-2)',
              background: on ? 'var(--accent-soft)' : 'transparent',
              color: on ? 'var(--accent)' : 'var(--fg-3)',
            }}
          >
            {option.label} <span style={{ opacity: 0.7 }}>{counts[option.id]}</span>
          </button>
        );
      })}
    </div>
  );
}

export function listCounts(endedFlags: readonly boolean[]): Record<ListView, number> {
  const ended = endedFlags.filter(Boolean).length;
  return { current: endedFlags.length - ended, ended, all: endedFlags.length };
}
