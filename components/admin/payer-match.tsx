import { isBep20Hash } from "@/config/bep20";

export function PayerMatch({hash, checked, onChange}: {hash: string | null; checked: boolean; onChange: (checked: boolean) => void}) {
  return (
    <div className="my-3 space-y-2 text-[12px] text-fg-muted">
      {hash && isBep20Hash(hash) && <a className="link-line text-accent" href={"https://bscscan.com/tx/" + hash} target="_blank" rel="noopener noreferrer">View transfer on BscScan ↗</a>}
      <label className="flex items-start gap-2">
        <input type="checkbox" className="mt-0.5" checked={checked} onChange={e => onChange(e.target.checked)} />
        I matched this customer&rsquo;s private withdrawal receipt or wallet ownership to this transfer.
      </label>
    </div>
  );
}
