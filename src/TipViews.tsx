import { CONNECT_TIPS, REGION_NOTE } from "./tips";

/** Shown wherever someone picks a region, preset or frequency. */
export const RegionNote = () => <p className="regionnote" role="note">{REGION_NOTE}</p>;

export function ConnectTips({ open = false }: { open?: boolean }) {
  return (
    <details className="tips" open={open}>
      <summary>Device not found or not answering?</summary>
      <ul>{CONNECT_TIPS.map((t) => <li key={t}>{t}</li>)}</ul>
    </details>
  );
}
