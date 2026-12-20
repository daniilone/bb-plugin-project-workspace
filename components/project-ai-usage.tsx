import { useEffect, useMemo, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Icon } from "./ui/icon";
import { errorMessage } from "./utils";
import { ANTHROPIC_PRICING, OPENAI_PRICING } from "../lib/ai-api-pricing";
import { addAiUsage, emptyAiUsage, type AiUsage, type AiUsageRow, type ProjectAiUsage, type projectAiUsageRpc } from "../lib/project-ai-usage-contract";

type Range = { from: string | null; through: string | null };
type Entity = { id: string | null; name: string };
type Breakdown = Entity & { usage: AiUsage; children?: Breakdown[] };
type Metric = "tokens" | "estimatedUsd";
const dayMs = 86_400_000;
const number = new Intl.NumberFormat("en-US");
const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 });
const dayFormat = new Intl.DateTimeFormat("en-US", { day: "numeric", month: "short", timeZone: "UTC" });
const monthFormat = new Intl.DateTimeFormat("en-US", { month: "short", year: "numeric", timeZone: "UTC" });
const rangeDateFormat = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" });
const noCoordinator = { id: null, name: "No orchestrator" };
const surface = "min-w-0 rounded-lg border border-border bg-card";
const field = "w-full min-w-0 rounded-md border border-input bg-background px-2 py-1.5 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";
const dateKey = (date: number) => new Date(date).toISOString().slice(0, 10);
const recent = (days: number): Range => {
  const now = Date.now();
  return { from: dateKey(now - (days - 1) * dayMs), through: dateKey(now) };
};
const providerNames = new Map([
  ["codex", "Codex"], ["claude-code", "Claude Code"], ["openai", "OpenAI"],
  ["anthropic", "Anthropic"], ["pi", "Pi"],
]);
const providerName = (id: string) => providerNames.get(id) ?? id;
const money = (value: number) => value > 0 && value < 0.01 ? "< " + usd.format(0.01) : usd.format(value);
const cost = (usage: AiUsage) => usage.pricedTokens === 0 && usage.tokens > 0 ? "—" : money(usage.estimatedUsd);

function sum(rows: Iterable<AiUsage>) {
  const total = emptyAiUsage();
  for (const row of rows) addAiUsage(total, row);
  return total;
}

function breakdown(rows: AiUsageRow[], key: "provider" | "model" | "team" | "member" | "group" | "coordinator", options: Entity[], includeEmpty = false) {
  const buckets = new Map<string | null, AiUsageRow[]>();
  for (const row of rows) {
    const bucket = buckets.get(row[key]) ?? [];
    bucket.push(row);
    buckets.set(row[key], bucket);
  }
  return options.flatMap((option) => {
    const items = buckets.get(option.id) ?? [];
    return includeEmpty || items.length ? [{ ...option, items, usage: sum(items) }] : [];
  }).sort((a, b) => b.usage.tokens - a.usage.tokens || a.name.localeCompare(b.name, "en-US"));
}

export function ProjectAiUsagePage({ projectId }: { projectId: string }) {
  const rpc = useRpc<typeof projectAiUsageRpc>();
  const [range, setRange] = useState(() => recent(30));
  const [period, setPeriod] = useState(30);
  const [custom, setCustom] = useState(() => recent(30));
  const [group, setGroup] = useState("");
  const [provider, setProvider] = useState("");
  const [team, setTeam] = useState("");
  const [coordinator, setCoordinator] = useState("");
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ range: Range; revision: number; data?: ProjectAiUsage; error?: string }>();

  useEffect(() => {
    let active = true;
    void rpc.call("project_ai_usage", { projectId, ...range }).then((data) => {
      if (active) setResult({ range, revision, data });
    }).catch((cause) => {
      if (active) setResult({ range, revision, error: errorMessage(cause) });
    });
    return () => { active = false; };
  }, [rpc, projectId, range, revision]);

  const ready = result?.range === range && result.revision === revision;
  const data = ready ? result.data : undefined;
  const error = ready ? result.error : undefined;
  const groupOptions = data ? [{ id: null, name: "No group" }, ...data.groups] : [];
  const teamOptions = data ? [{ id: null, name: "No team" }, ...data.teams] : [];
  const coordinatorOptions = data ? [noCoordinator, ...data.coordinators] : [];
  const providerOptions = useMemo(() => [...new Set(data?.rows.map((row) => row.provider))].sort()
    .map((id) => ({ id, name: providerName(id) })), [data]);
  // An option can disappear when the period changes. Keep the report usable.
  const selectedGroup = groupOptions.some(({ id }) => (id ?? "-") === group) ? group : "";
  const selectedTeam = teamOptions.some(({ id }) => (id ?? "-") === team) ? team : "";
  const selectedCoordinator = coordinatorOptions.some(({ id }) => (id ?? "-") === coordinator) ? coordinator : "";
  const selectedProvider = providerOptions.some(({ id }) => id === provider) ? provider : "";

  return (
    <section aria-label="AI Usage" className="@container min-h-0 min-w-0 flex-1 overflow-auto bg-muted/20">
      <div className="mx-auto max-w-7xl space-y-4 p-3 @lg:p-5">
        <div className={surface + " space-y-3 p-3 @lg:p-4"}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Date range">
              {[7, 30, 90, 0, -1].map((days) => (
                <Button key={days} size="sm" variant={period === days ? "secondary" : "ghost"} aria-pressed={period === days} onClick={() => {
                  setPeriod(days);
                  if (days === 0) setRange({ from: null, through: null });
                  else if (days > 0) setRange(recent(days));
                }}>{days === -1 ? "Custom range" : days === 0 ? "All time" : days + " days"}</Button>
              ))}
            </div>
            <Button size="sm" variant="outline" onClick={() => {
              if (period > 0) setRange(recent(period));
              setRevision((value) => value + 1);
            }}><Icon name="RefreshCw" aria-hidden="true" />Refresh</Button>
          </div>
          {period === -1 ? (
            <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
              event.preventDefault();
              if (custom.from && custom.through && custom.from <= custom.through) setRange({ ...custom });
            }}>
              <label className="grid gap-1 text-xs text-muted-foreground">From<Input type="date" required value={custom.from ?? ""} max={custom.through ?? undefined} onChange={(event) => setCustom({ ...custom, from: event.target.value })} /></label>
              <label className="grid gap-1 text-xs text-muted-foreground">Through<Input type="date" required value={custom.through ?? ""} min={custom.from ?? undefined} onChange={(event) => setCustom({ ...custom, through: event.target.value })} /></label>
              <Button size="sm" type="submit">Apply</Button>
            </form>
          ) : null}
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span>{range.from === null ? "All time" : dateLabel(range.from) + " — " + dateLabel(range.through!)} · UTC</span>
          </div>
          {data ? (
            <div className="grid gap-2 @lg:grid-cols-2 @3xl:grid-cols-4">
              <DimensionFilter label="Thread group" all="All groups" options={groupOptions} value={selectedGroup} onChange={setGroup} />
              <DimensionFilter label="Orchestrator" all="All orchestrators" options={coordinatorOptions} value={selectedCoordinator} onChange={setCoordinator} />
              <DimensionFilter label="Team" all="All teams" options={teamOptions} value={selectedTeam} onChange={setTeam} />
              <DimensionFilter label="Provider" all="All providers" options={providerOptions} value={selectedProvider} onChange={setProvider} />
            </div>
          ) : null}
        </div>
        {error ? <div role="alert" className={surface + " p-4 text-sm text-destructive"}>Could not load AI usage. {error}</div> : null}
        {!ready ? <p role="status" className="p-3 text-sm text-muted-foreground">Loading project AI usage…</p> : null}
        {data ? <UsageReport data={data} range={range} group={selectedGroup} team={selectedTeam} provider={selectedProvider} coordinator={selectedCoordinator} onGroup={setGroup} onCoordinator={setCoordinator} /> : null}
      </div>
    </section>
  );
}

function dateLabel(date: string) {
  return rangeDateFormat.format(new Date(date));
}

function DimensionFilter({ label, all, options, value, onChange }: {
  label: string;
  all: string;
  options: Entity[];
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <label className="grid min-w-0 gap-1 text-xs text-muted-foreground">
      {label}
      <select className={field + " text-foreground"} value={value} onChange={(event) => onChange(event.target.value)}>
        <option value="">{all}</option>
        {options.map(({ id, name }) => <option key={id ?? "-"} value={id ?? "-"}>{name}</option>)}
      </select>
    </label>
  );
}

function UsageReport({ data, range, group, team, provider, coordinator, onGroup, onCoordinator }: {
  data: ProjectAiUsage;
  range: Range;
  group: string;
  team: string;
  provider: string;
  coordinator: string;
  onGroup: (value: string) => void;
  onCoordinator: (value: string) => void;
}) {
  const rows = useMemo(() => data.rows.filter((row) =>
    (!group || (row.group ?? "-") === group) &&
    (!team || (row.team ?? "-") === team) &&
    (!provider || provider === row.provider) &&
    (!coordinator || (row.coordinator ?? "-") === coordinator)), [data, group, team, provider, coordinator]);
  const totals = sum(rows);
  const unpriced = totals.tokens - totals.pricedTokens;
  const providers = breakdown(rows, "provider", [...new Set(rows.map(({ provider }) => provider))].map((id) => ({ id, name: providerName(id) })))
    .map((entry) => ({
      ...entry,
      children: breakdown(entry.items, "model", [...new Set(entry.items.map(({ model }) => model))]
        .map((id) => ({ id, name: id ?? "Unknown model" }))),
    }));
  const teams = breakdown(rows, "team", [...data.teams, { id: null, name: "No team" }]
    .filter(({ id }) => !team || (id ?? "-") === team), !group && !provider && !coordinator)
    .map((entry) => ({
      ...entry,
      children: entry.id === null ? undefined : breakdown(entry.items, "member",
        [...(data.teams.find(({ id }) => id === entry.id)?.members ?? []), { id: null, name: "Unknown team member" }], !group && !provider && !coordinator)
        .filter(({ id, usage }) => id !== null || usage.tokens > 0),
    }));
  const groups = breakdown(rows, "group", [...data.groups, { id: null, name: "No group" }]
    .filter(({ id }) => !group || (id ?? "-") === group), !team && !provider && !coordinator);
  const coordinators = breakdown(rows, "coordinator", [...data.coordinators, noCoordinator]
    .filter(({ id }) => !coordinator || (id ?? "-") === coordinator), !group && !team && !provider);

  return (
    <>
      <dl className="grid grid-cols-2 gap-2 @lg:grid-cols-4">
        <MetricCard label="Total tokens" value={number.format(totals.tokens)} />
        <MetricCard label="Input tokens" value={number.format(totals.input)} note={totals.cacheRead + totals.cacheWrite > 0
          ? "Cache tokens: " + number.format(totals.cacheRead + totals.cacheWrite) : undefined} />
        <MetricCard label="Output tokens" value={number.format(totals.output)} />
        <MetricCard label="Estimated API cost · USD" value={cost(totals)} note={unpriced ? number.format(unpriced) + " unpriced tokens" : undefined} />
      </dl>
      {rows.length ? <UsageChart key={(range.from ?? "") + (range.through ?? "") + group + team + provider + coordinator} rows={rows} range={range} /> :
        <p className={surface + " p-4 text-sm text-muted-foreground"}>No token usage for the selected dates and filters.</p>}
      <div className="grid gap-3 @5xl:grid-cols-2">
        <UsageTable title="Providers and models" items={providers} total={totals.tokens} />
        <UsageTable title="Orchestrators" items={coordinators} total={totals.tokens} onSelect={(id) => onCoordinator((id ?? "-") === coordinator ? "" : id ?? "-")} />
      </div>
      <div className="grid gap-3 @5xl:grid-cols-2">
        <UsageTable title="Teams and members" items={teams} total={totals.tokens} />
        <UsageTable title="Thread groups" items={groups} total={totals.tokens} onSelect={(id) => onGroup((id ?? "-") === group ? "" : id ?? "-")} />
      </div>
      <details className={surface + " px-4 py-3 text-xs text-muted-foreground"}>
        <summary className="cursor-pointer font-medium text-foreground">How usage is calculated</summary>
        <p className="mt-2">The report includes recorded usage from archived and hidden BB threads. Orchestrator totals include usage from their own threads and from delegated teams and members. Main threads use their current profile. New assignments keep the orchestrator recorded at delegation, while older assignments use the available thread history.</p>
        {data.threadsWithoutUsage > 0 ? <p className="mt-2">Threads with no recorded usage: {number.format(data.threadsWithoutUsage)}.</p> : null}
        <p className="mt-2">Estimates use standard text API rates in USD and account for caching. Subscription fees, long-context surcharges, special modes, and paid tools are excluded.</p>
        <div className="mt-2 flex flex-wrap gap-3">
          <a className="text-foreground underline" href={OPENAI_PRICING} target="_blank" rel="noreferrer">OpenAI pricing</a>
          <a className="text-foreground underline" href={ANTHROPIC_PRICING} target="_blank" rel="noreferrer">Anthropic pricing</a>
        </div>
      </details>
    </>
  );
}

function MetricCard({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className={surface + " px-3 py-3 @lg:px-4"}>
      <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
      <dd className="mt-1 break-words text-xl font-semibold tabular-nums @lg:text-2xl">{value}</dd>
      {note ? <dd className="mt-0.5 text-xs text-muted-foreground">{note}</dd> : null}
    </div>
  );
}

function chartPoints(rows: AiUsageRow[], range: Range) {
  const dates = rows.map(({ date }) => date).sort();
  const first = range.from ?? dates[0];
  const last = range.through ?? dates[dates.length - 1];
  const length = (Date.parse(last) - Date.parse(first)) / dayMs;
  const mode = length > 1095 ? "year" : length > 92 ? "month" : "day";
  const keyOf = (date: string) => mode === "year" ? date.slice(0, 4) + "-01-01" : mode === "month" ? date.slice(0, 7) + "-01" : date;
  const byDate = new Map<string, AiUsage>();
  for (const row of rows) {
    const key = keyOf(row.date);
    const entry = byDate.get(key) ?? emptyAiUsage();
    addAiUsage(entry, row);
    byDate.set(key, entry);
  }
  // Keep the chart bounded even when the custom range spans many decades.
  if (length <= 36_525) {
    const current = new Date(keyOf(first));
    const end = Date.parse(last);
    while (current.getTime() <= end) {
      const key = dateKey(current.getTime());
      if (!byDate.has(key)) byDate.set(key, emptyAiUsage());
      if (mode === "year") current.setUTCFullYear(current.getUTCFullYear() + 1);
      else if (mode === "month") current.setUTCMonth(current.getUTCMonth() + 1);
      else current.setUTCDate(current.getUTCDate() + 1);
    }
  }
  return [...byDate].sort(([a], [b]) => a.localeCompare(b)).map(([key, usage]) => ({
    key, usage, label: mode === "year" ? key.slice(0, 4) : (mode === "month" ? monthFormat : dayFormat).format(new Date(key)),
  }));
}

function UsageChart({ rows, range }: { rows: AiUsageRow[]; range: Range }) {
  const [metric, setMetric] = useState<Metric>("tokens");
  const [selected, setSelected] = useState<string>();
  const points = useMemo(() => chartPoints(rows, range), [rows, range]);
  const maximum = points.reduce((top, { usage }) => Math.max(top, usage[metric]), 0);
  const active = points.find(({ key }) => key === selected);
  const labelStep = Math.max(1, Math.ceil(points.length / 5));

  return (
    <section className={surface + " space-y-3 p-3 @lg:p-4"}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">Usage over time</h2>
        <div className="flex gap-1" role="group" aria-label="Chart metric">
          <Button size="sm" variant={metric === "tokens" ? "secondary" : "ghost"} aria-pressed={metric === "tokens"} onClick={() => setMetric("tokens")}>Tokens</Button>
          <Button size="sm" variant={metric === "estimatedUsd" ? "secondary" : "ghost"} aria-pressed={metric === "estimatedUsd"} onClick={() => setMetric("estimatedUsd")}>Estimated API cost</Button>
        </div>
      </div>
      {metric === "estimatedUsd" && !rows.some(({ pricedTokens }) => pricedTokens > 0) ? (
        <p className="py-4 text-sm text-muted-foreground">API pricing is unavailable for the selected models.</p>
      ) : (
        <>
          <div className="flex min-h-5 flex-wrap justify-between gap-x-2 text-xs tabular-nums text-muted-foreground">
            <span>{active ? active.label + " · " + (metric === "tokens" ? number.format(active.usage.tokens) : cost(active.usage)) : "Select a bar to see its value"}</span>
            <span>{metric === "tokens" ? compact.format(maximum) + " tokens" : money(maximum)}</span>
          </div>
          <div className="overflow-x-auto px-1 pb-1">
            <div style={{ minWidth: Math.max(220, points.length * 5) }} className="flex h-32 items-end gap-px border-b border-border @lg:h-44 @lg:gap-1">
              {points.map(({ key, label, usage }) => {
                const caption = label + " · " + (metric === "tokens" ? number.format(usage.tokens) + " tokens" : cost(usage));
                return (
                  <button type="button" key={key} aria-label={caption} title={caption} aria-pressed={key === selected}
                    className="flex h-full min-w-0 flex-1 items-end rounded-t-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    onFocus={() => setSelected(key)} onPointerEnter={() => setSelected(key)} onClick={() => setSelected(key)}>
                    <span className={"w-full rounded-t-sm bg-primary " + (key === selected ? "opacity-100" : "opacity-70")}
                      style={{ height: maximum > 0 ? Math.max(1, usage[metric] / maximum * 100) + "%" : "1%" }} />
                  </button>
                );
              })}
            </div>
            <div className="mt-1 flex justify-between gap-2 text-[10px] text-muted-foreground" style={{ minWidth: Math.max(220, points.length * 5) }}>
              {points.filter((_, index) => index === points.length - 1 || (index % labelStep === 0 && index < points.length - labelStep / 2))
                .map(({ key, label }) => <span key={key}>{label}</span>)}
            </div>
          </div>
        </>
      )}
    </section>
  );
}

function UsageTable({ title, items, total, onSelect }: {
  title: string;
  items: Breakdown[];
  total: number;
  onSelect?: (id: string | null) => void;
}) {
  const [expanded, setExpanded] = useState<ReadonlySet<string | null>>(() => new Set());
  const stats = ({ tokens, pricedTokens, estimatedUsd }: AiUsage) => (
    <>
      <td className="px-2 py-2 text-right tabular-nums">{number.format(tokens)}</td>
      <td className="whitespace-nowrap px-2 py-2 text-right tabular-nums" title={tokens > pricedTokens ? number.format(tokens - pricedTokens) + " unpriced tokens" : undefined}>
        {pricedTokens > 0 && pricedTokens < tokens ? "≈ " : ""}{pricedTokens === 0 && tokens > 0 ? "—" : money(estimatedUsd)}
      </td>
    </>
  );
  return (
    <section className={surface + " overflow-hidden"}>
      <h2 className="border-b border-border px-4 py-3 text-sm font-semibold">{title}</h2>
      {items.length ? (
        <div className="overflow-x-auto">
          <table aria-label={title} className="w-full text-xs">
            <thead className="bg-muted/30 text-muted-foreground">
              <tr><th scope="col" className="px-3 py-2 text-left font-medium">Name</th><th scope="col" className="px-2 py-2 text-right font-medium">Tokens</th><th scope="col" className="whitespace-nowrap px-2 py-2 text-right font-medium">API · USD</th></tr>
            </thead>
            {items.map(({ id, name, usage, children }) => (
              <tbody key={id ?? "-"} className="border-t border-border">
                <tr>
                  <th scope="row" className="min-w-28 px-3 py-2 text-left font-medium">
                    {children?.length ? (
                      <button type="button" aria-expanded={expanded.has(id)} className="flex items-center gap-1 text-left hover:underline" onClick={() => setExpanded((previous) => {
                        const next = new Set(previous);
                        if (next.has(id)) next.delete(id);
                        else next.add(id);
                        return next;
                      })}><Icon name={expanded.has(id) ? "ChevronDown" : "ChevronRight"} className="size-3 shrink-0" aria-hidden="true" /><span className="break-all">{name}</span></button>
                    ) : onSelect ? <button type="button" className="text-left hover:underline" onClick={() => onSelect(id)}>{name}</button> : name}
                    <div aria-hidden="true" className="mt-1 h-0.5 w-full max-w-36 rounded bg-muted">
                      <div className="h-full rounded bg-primary/70" style={{ width: (total > 0 ? usage.tokens / total * 100 : 0) + "%" }} />
                    </div>
                  </th>
                  {stats(usage)}
                </tr>
                {expanded.has(id) ? children?.map((child) => (
                  <tr key={child.id ?? "-"} className="bg-muted/30">
                    <th scope="row" className="break-all py-2 pl-7 pr-3 text-left font-normal text-muted-foreground">{child.name}</th>
                    {stats(child.usage)}
                  </tr>
                )) : null}
              </tbody>
            ))}
          </table>
        </div>
      ) : <p className="px-4 py-3 text-xs text-muted-foreground">No data for the selected filters.</p>}
    </section>
  );
}
