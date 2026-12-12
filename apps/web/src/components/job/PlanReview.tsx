"use client";
/* eslint-disable @next/next/no-img-element */

import { useState } from "react";
import { FilmPlan, jobPaths, type FilmPlanItem, type GateDecision } from "@agentcast/shared";
import { fileUrl } from "@/lib/api";
import { useArtifact } from "@/lib/useArtifact";

// The film plan review (PRD §5.1): which pages get a browser agent, in what order, before any agent
// has run. Everything else on the site is listed so a wrong call can be seen and reversed.

type Row = { item: FilmPlanItem; selected: boolean };

export default function PlanReview({
  jobId,
  version,
  onApprove,
}: {
  jobId: string;
  version: number | undefined;
  onApprove: (decision: GateDecision<"gate-plan">) => Promise<unknown>;
}) {
  const { data: plan } = useArtifact(jobId, jobPaths.filmPlan, FilmPlan, version);
  const [rows, setRows] = useState<Row[]>();
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<string>();

  if (!plan) return <p className="rv-meta">Loading the plan…</p>;
  const current =
    rows ??
    plan.items
      .filter((item) => item.tier !== "skip")
      .map((item) => ({ item, selected: item.tier === "demo" }))
      // Chosen pages first, so the order on screen is the order agents take them.
      .sort((a, b) => Number(b.selected) - Number(a.selected));
  const left = plan.items.filter((item) => item.tier === "skip");
  const chosen = current.filter((r) => r.selected);

  const move = (i: number, by: number) => {
    const next = [...current];
    const j = i + by;
    if (j < 0 || j >= next.length) return;
    [next[i], next[j]] = [next[j]!, next[i]!];
    setRows(next);
  };
  const toggle = (i: number, selected: boolean) =>
    setRows(current.map((r, j) => (j === i ? { ...r, selected } : r)));

  const approve = async () => {
    setSending(true);
    setProblem(undefined);
    try {
      await onApprove({ action: "approve", demos: chosen.map((r) => r.item.url) });
    } catch (err) {
      setProblem((err as Error).message);
      setSending(false);
    }
  };

  return (
    <section className="rv-flows" aria-label="Pages to demo">
      <ol className="rv">
        {current.map((row, i) => (
          <li key={row.item.url} className={`rv-item ${row.selected ? "" : "off"}`}>
            <div className="rv-main">
              <input
                type="checkbox"
                className="chk"
                checked={row.selected}
                disabled={sending}
                onChange={(e) => toggle(i, e.target.checked)}
                aria-label={`Send an agent to “${row.item.title}”`}
              />
              <div className="rv-text">
                <p className="rv-title">{row.item.title}</p>
                <p className="rv-why">{row.item.why}</p>
                <p className="rv-meta">
                  {row.selected ? `Agent ${chosen.indexOf(row)  + 1}` : "Glimpse in the wall of pages"} · {row.item.label}
                </p>
              </div>
              <div className="frames" data-ui>
                {row.item.capture ? (
                  <img className="fr" src={fileUrl(jobId, row.item.capture)} alt={`${row.item.label} page`} loading="lazy" />
                ) : (
                  <span className="fr fr-empty">No screenshot</span>
                )}
              </div>
              <div className="rv-move">
                <button type="button" className="step-btn" onClick={() => move(i, -1)} disabled={sending || i === 0} aria-label={`Move “${row.item.title}” up`}>↑</button>
                <button type="button" className="step-btn" onClick={() => move(i, 1)} disabled={sending || i === current.length - 1} aria-label={`Move “${row.item.title}” down`}>↓</button>
              </div>
            </div>
          </li>
        ))}
      </ol>
      {plan.uncovered.length > 0 && (
        <p className="rv-meta">No public way to show: {plan.uncovered.join("; ")}.</p>
      )}
      {left.length > 0 && (
        <details className="rv-meta">
          <summary>{left.length} pages left out of the film</summary>
          <ul>
            {left.map((item) => (
              <li key={item.url}>{item.label}: {item.why}</li>
            ))}
          </ul>
        </details>
      )}
      {problem && <p className="rv-bad" role="alert">{problem}</p>}
      <div className="rv-foot">
        <span className="spacer" />
        <button type="button" className="ab ab-f" disabled={sending || chosen.length === 0} onClick={approve}>
          Send {chosen.length} {chosen.length === 1 ? "agent" : "agents"} <span className="arr" aria-hidden="true">→</span>
        </button>
      </div>
    </section>
  );
}
