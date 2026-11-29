'use client';

import Link from 'next/link';
import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import {
  faArrowDown,
  faArrowUp,
  faBoxesStacked,
  faCalendarDays,
  faChartLine,
  faChevronRight,
  faClockRotateLeft,
  faFileInvoice,
  faInbox,
  faIndianRupeeSign,
  faLayerGroup,
  faListCheck,
  faPlus,
  faTriangleExclamation,
  faTruck,
  faTruckRampBox,
  faWarehouse,
  type IconDefinition,
} from '@fortawesome/free-solid-svg-icons';
import { Skeleton } from '@/components/ui/skeleton';
import { ErrorState } from '@/components/ui/error-state';
import { useCan, useSession } from '@/lib/auth';
import { money } from '@/lib/format';
import { fetchDashboard } from '@/features/analytics/api';
import { analyticsKeys } from '@/features/analytics/keys';
import { LineChart } from '@/features/analytics/charts';
import { errorMessage } from '@/features/analytics/report-frame';
import type { DashboardResponse } from '@/features/analytics/types';

// Red, white and black only. Red marks what needs attention (and the one
// primary action); everything else is black text on white with hairline
// borders. Icons are Font Awesome Free solid (CC BY 4.0), one family, one size.
const RED = 'text-[var(--color-primary)]';
const INK = 'text-[#111111]';
const MUTED = 'text-zinc-600';
const PANEL = 'rounded-md border border-zinc-200 bg-white';

function num(value: string | number | null | undefined): number {
  if (value === null || value === undefined) return 0;
  const parsed = typeof value === 'number' ? value : Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function isBlank(data: DashboardResponse): boolean {
  const anySeries = (data.salesSeries ?? []).some((p) => num(p.netSales) > 0);
  return (
    !anySeries &&
    num(data.netSalesToday?.total) === 0 &&
    num(data.netSalesMtd?.total) === 0 &&
    (data.lowStock?.count ?? 0) === 0 &&
    (data.overdueTasks?.count ?? 0) === 0 &&
    (data.openTasks?.count ?? 0) === 0 &&
    num(data.wastage?.value) === 0
  );
}

// ─── building blocks ─────────────────────────────────────────────────────────

function SectionTitle({ title, action }: { title: string; action?: ReactNode }) {
  return (
    <div className="flex items-end justify-between gap-3">
      <h2 className={`text-sm font-semibold ${INK}`}>{title}</h2>
      {action}
    </div>
  );
}

function TextLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Link
      href={href}
      className={`inline-flex items-center gap-1 text-xs font-medium ${MUTED} hover:text-[var(--color-primary)] focus-visible:outline-none focus-visible:text-[var(--color-primary)] focus-visible:underline`}
    >
      {children}
      <FontAwesomeIcon icon={faChevronRight} className="h-2.5 w-2.5" aria-hidden />
    </Link>
  );
}

function Change({ pct }: { pct: number | null | undefined }) {
  if (pct === null || pct === undefined) return null;
  const up = pct >= 0;
  return (
    <span className={`inline-flex items-center gap-1 font-semibold tabular-nums ${up ? INK : RED}`}>
      <FontAwesomeIcon icon={up ? faArrowUp : faArrowDown} className="h-2.5 w-2.5" aria-hidden />
      {Math.abs(pct).toFixed(1)}%
    </span>
  );
}

/**
 * One metric. A count that needs action shows in red; nothing else does. The
 * whole tile is the link when the account can open the underlying screen.
 */
function Metric({
  label,
  value,
  icon,
  note,
  pct,
  attention = false,
  href,
}: {
  label: string;
  value: string;
  icon: IconDefinition;
  note?: string;
  pct?: number | null;
  attention?: boolean;
  href?: string | undefined;
}) {
  const body = (
    <>
      <div className="flex items-center justify-between gap-2">
        <span className={`inline-flex items-center gap-2 text-xs font-medium ${MUTED}`}>
          <FontAwesomeIcon icon={icon} className="h-3.5 w-3.5 text-zinc-500" aria-hidden />
          {label}
        </span>
        {href ? (
          <FontAwesomeIcon
            icon={faChevronRight}
            className="h-2.5 w-2.5 text-zinc-300 transition-colors group-hover:text-[var(--color-primary)]"
            aria-hidden
          />
        ) : null}
      </div>
      <p className={`mt-2 text-2xl font-semibold tracking-tight tabular-nums ${attention ? RED : INK}`}>{value}</p>
      {pct !== undefined || note ? (
        <p className={`mt-1 flex flex-wrap items-center gap-x-1.5 text-xs ${MUTED}`}>
          <Change pct={pct} />
          {note ? <span>{note}</span> : null}
        </p>
      ) : null}
    </>
  );
  const box = `${PANEL} block h-full px-4 py-3.5`;
  return href ? (
    <Link
      href={href}
      className={`${box} group transition-colors hover:border-[var(--color-primary)] focus-visible:border-[var(--color-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-primary)]/25`}
    >
      {body}
    </Link>
  ) : (
    <div className={box}>{body}</div>
  );
}

function Shortcut({ title, description, href, icon }: { title: string; description: string; href: string; icon: IconDefinition }) {
  return (
    <li>
      <Link
        href={href}
        className={`${PANEL} group flex h-full items-center gap-3 px-4 py-3 transition-colors hover:border-[var(--color-primary)] focus-visible:border-[var(--color-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-primary)]/25`}
      >
        <FontAwesomeIcon
          icon={icon}
          className={`h-4 w-4 shrink-0 ${INK} transition-colors group-hover:text-[var(--color-primary)]`}
          aria-hidden
        />
        <span className="min-w-0 flex-1">
          <span className={`block text-sm font-semibold ${INK}`}>{title}</span>
          <span className={`block text-xs ${MUTED}`}>{description}</span>
        </span>
        <FontAwesomeIcon
          icon={faChevronRight}
          className="h-2.5 w-2.5 shrink-0 text-zinc-300 transition-colors group-hover:text-[var(--color-primary)]"
          aria-hidden
        />
      </Link>
    </li>
  );
}

function EmptyNote({ children }: { children: ReactNode }) {
  return <p className={`py-8 text-center text-sm ${MUTED}`}>{children}</p>;
}

function DashboardSkeletons() {
  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
        {Array.from({ length: 5 }).map((_, i) => (
          <Skeleton key={i} className="h-[104px] rounded-md" />
        ))}
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {Array.from({ length: 6 }).map((_, i) => (
          <Skeleton key={i} className="h-14 rounded-md" />
        ))}
      </div>
      <Skeleton className="h-[280px] rounded-md" />
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-5">
        <Skeleton className="h-[220px] rounded-md lg:col-span-3" />
        <Skeleton className="h-[220px] rounded-md lg:col-span-2" />
      </div>
    </div>
  );
}

// ─── page ────────────────────────────────────────────────────────────────────

export default function DashboardPage() {
  const { user } = useSession();
  const can = useCan();

  const query = useQuery({
    queryKey: analyticsKeys.dashboard(),
    queryFn: fetchDashboard,
    staleTime: 60 * 1000,
    refetchOnWindowFocus: false,
  });
  const data = query.data;

  const canReceive = can('purchase.record.create') || can('inventory.transaction.create');
  const first = user?.fullName?.split(' ')[0];
  const firstName = first ? first.charAt(0).toUpperCase() + first.slice(1) : null;

  return (
    <div className="w-full space-y-6">
      {/* ── header ─────────────────────────────────────────────────────── */}
      <header className="flex flex-col gap-3 border-b border-zinc-200 pb-5 md:flex-row md:items-end md:justify-between">
        <div className="min-w-0">
          <p className={`text-[11px] font-semibold uppercase tracking-[0.08em] ${RED}`}>Dashboard</p>
          <h1 className={`mt-0.5 text-xl font-semibold tracking-tight sm:text-2xl ${INK}`}>
            {firstName ? `${firstName}'s overview` : "Bob's Momo overview"}
          </h1>
          {data?.businessDate ? (
            <p className={`mt-1 flex items-center gap-1.5 text-sm ${MUTED}`}>
              <FontAwesomeIcon icon={faCalendarDays} className="h-3 w-3 text-zinc-500" aria-hidden />
              Business date{' '}
              <span className={`font-medium ${INK}`}>
                {new Date(data.businessDate).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })}
              </span>
            </p>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {data?.todaysSalesEntry ? (
            <span className={`inline-flex items-center gap-2 text-xs font-medium ${data.todaysSalesEntry.entered ? MUTED : RED}`}>
              <span
                aria-hidden
                className={`h-1.5 w-1.5 rounded-full ${data.todaysSalesEntry.entered ? 'bg-zinc-400' : 'bg-[var(--color-primary)]'}`}
              />
              {data.todaysSalesEntry.entered ? "Today's sales recorded" : "Today's sales not entered yet"}
            </span>
          ) : null}
          {canReceive ? (
            <Link
              href="/inventory/receive"
              className="inline-flex items-center gap-2 rounded-md bg-[var(--color-primary)] px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-[var(--color-primary-deep)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-primary)] focus-visible:ring-offset-2"
            >
              <FontAwesomeIcon icon={faPlus} className="h-3 w-3" aria-hidden />
              Record new stock
            </Link>
          ) : null}
        </div>
      </header>

      {query.isPending ? (
        <DashboardSkeletons />
      ) : query.isError ? (
        <ErrorState message={errorMessage(query.error)} onRetry={() => void query.refetch()} />
      ) : !data ? null : (
        <>
          {data.errors && data.errors.length > 0 ? (
            <div className={`${PANEL} flex items-start gap-3 border-l-2 border-l-[var(--color-primary)] px-4 py-3`}>
              <FontAwesomeIcon icon={faTriangleExclamation} className={`mt-0.5 h-3.5 w-3.5 ${RED}`} aria-hidden />
              <div className="text-sm">
                <p className={`font-semibold ${INK}`}>Some figures could not be calculated</p>
                <p className={`mt-0.5 text-xs ${MUTED}`}>{data.errors.join(', ')}. The remaining figures are accurate.</p>
              </div>
            </div>
          ) : null}

          {isBlank(data) ? (
            <div className={`${PANEL} px-6 py-8 text-center`}>
              <p className={`text-sm font-semibold ${INK}`}>No activity recorded yet</p>
              <p className={`mt-1 text-sm ${MUTED}`}>Start by recording a delivery or entering today&apos;s sales.</p>
              <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                {canReceive ? (
                  <Link
                    href="/inventory/receive"
                    className="inline-flex items-center gap-2 rounded-md bg-[var(--color-primary)] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[var(--color-primary-deep)]"
                  >
                    Record new stock
                  </Link>
                ) : null}
                {can('sales.entry.create') ? (
                  <Link
                    href="/sales/entry"
                    className={`inline-flex items-center gap-2 rounded-md border border-zinc-300 bg-white px-3.5 py-2 text-xs font-semibold ${INK} hover:border-zinc-400`}
                  >
                    Enter today&apos;s sales
                  </Link>
                ) : null}
              </div>
            </div>
          ) : null}

          {/* ── key figures ────────────────────────────────────────────── */}
          <section className="space-y-3" aria-labelledby="dash-figures">
            <h2 id="dash-figures" className="sr-only">
              Key figures
            </h2>
            <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
              {data.netSalesToday !== undefined ? (
                <Metric
                  label="Net sales today"
                  value={money(data.netSalesToday.total)}
                  icon={faIndianRupeeSign}
                  pct={data.netSalesToday.changePctVsSameDayLastWeek ?? null}
                  note="vs same day last week"
                  href={can('analytics.sales.read') ? '/reports/sales' : undefined}
                />
              ) : null}
              {data.netSalesMtd !== undefined ? (
                <Metric
                  label="Net sales this month"
                  value={money(data.netSalesMtd.total)}
                  icon={faChartLine}
                  pct={data.netSalesMtd.changePctVsLastMonth ?? null}
                  note={
                    data.netSalesMtd.daysEntered !== undefined && data.netSalesMtd.daysExpected !== undefined
                      ? `${data.netSalesMtd.daysEntered}/${data.netSalesMtd.daysExpected} days entered`
                      : 'vs last month'
                  }
                  href={can('analytics.sales.read') ? '/reports/sales' : undefined}
                />
              ) : null}
              {data.lowStock !== undefined ? (
                <Metric
                  label="Low stock"
                  value={String(data.lowStock.count)}
                  icon={faBoxesStacked}
                  note="items below reorder level"
                  attention={data.lowStock.count > 0}
                  href={can('inventory.stock.read') ? '/inventory/stock' : undefined}
                />
              ) : null}
              {data.pendingApprovals !== undefined
                ? (() => {
                    const purchase = data.pendingApprovals.purchaseRequests ?? 0;
                    const leave = data.pendingApprovals.leaveRequests ?? 0;
                    return (
                      <Metric
                        label="Pending approvals"
                        value={String(purchase + leave)}
                        icon={faInbox}
                        note={
                          [purchase ? `${purchase} purchase` : '', leave ? `${leave} leave` : ''].filter(Boolean).join(', ') ||
                          'nothing waiting'
                        }
                        attention={purchase + leave > 0}
                        href={can('purchase.request.read') ? '/purchases/requests' : undefined}
                      />
                    );
                  })()
                : null}
              {data.overdueTasks !== undefined ? (
                <Metric
                  label="Overdue tasks"
                  value={String(data.overdueTasks.count)}
                  icon={faListCheck}
                  note={data.openTasks?.count ? `${data.openTasks.count} open in total` : 'checklist items'}
                  attention={data.overdueTasks.count > 0}
                  href={can('task.task.read') ? '/tasks' : undefined}
                />
              ) : null}
            </div>
          </section>

          {/* ── shortcuts ──────────────────────────────────────────────── */}
          <section className="space-y-3">
            <SectionTitle title="Shortcuts" />
            <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {canReceive ? (
                <Shortcut title="Record new stock" description="Receive stock from a supplier" href="/inventory/receive" icon={faTruckRampBox} />
              ) : null}
              {can('inventory.stock.read') ? (
                <Shortcut title="Check stock" description="Current on-hand quantities" href="/inventory/stock" icon={faWarehouse} />
              ) : null}
              {can('inventory.stock.read') ? (
                <Shortcut title="Stock history" description="Every stock movement" href="/inventory/history" icon={faClockRotateLeft} />
              ) : null}
              {can('purchase.record.read') ? (
                <Shortcut title="Purchases" description="Supplier invoices and records" href="/purchases/records" icon={faFileInvoice} />
              ) : null}
              {can('vendor.vendor.read') ? (
                <Shortcut title="Suppliers" description="Supplier details and contacts" href="/vendors" icon={faTruck} />
              ) : null}
              {can('inventory.item.read') ? (
                <Shortcut title="Manage items" description="Catalogue, units and categories" href="/inventory/items" icon={faLayerGroup} />
              ) : null}
            </ul>
          </section>

          {/* ── sales ──────────────────────────────────────────────────── */}
          <section className="space-y-3">
            <SectionTitle
              title="Sales"
              action={can('analytics.sales.read') ? <TextLink href="/reports/sales">Sales report</TextLink> : undefined}
            />
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
              <div className={`${PANEL} p-4 lg:col-span-2`}>
                <p className={`text-xs font-medium ${MUTED}`}>Net sales by business date</p>
                <div className="mt-3">
                  {data.salesSeries && data.salesSeries.length > 0 ? (
                    <LineChart
                      title="Net sales by business date"
                      rows={data.salesSeries.map((p) => ({
                        label: p.businessDate.slice(5),
                        values: { net: num(p.netSales) },
                      }))}
                      series={[{ key: 'net', label: 'Net sales' }]}
                      formatValue={(v) => money(v.toFixed(0))}
                      height={200}
                    />
                  ) : (
                    <EmptyNote>No sales recorded for this period.</EmptyNote>
                  )}
                </div>
              </div>

              <div className={`${PANEL} p-4`}>
                <p className={`text-xs font-medium ${MUTED}`}>Today by store</p>
                {data.netSalesToday?.byOutlet && data.netSalesToday.byOutlet.length > 0 ? (
                  (() => {
                    const outlets = data.netSalesToday.byOutlet;
                    const total = outlets.reduce((sum, o) => sum + num(o.netSales), 0);
                    return (
                      <ul className="mt-3 space-y-4">
                        {outlets.map((o) => {
                          const pct = total > 0 ? (num(o.netSales) / total) * 100 : 0;
                          return (
                            <li key={o.outletId}>
                              <div className="flex items-baseline justify-between gap-2 text-sm">
                                <span className={`truncate font-medium ${INK}`}>{o.outletCode}</span>
                                <span className={`shrink-0 font-semibold tabular-nums ${INK}`}>{money(o.netSales)}</span>
                              </div>
                              <div className="mt-1.5 flex items-center gap-2">
                                <div className="h-1 flex-1 overflow-hidden rounded-full bg-zinc-100">
                                  <div className="h-full rounded-full bg-[var(--color-primary)]" style={{ width: `${Math.min(100, Math.max(2, pct))}%` }} />
                                </div>
                                <span className={`w-9 text-right text-xs tabular-nums ${MUTED}`}>{pct.toFixed(0)}%</span>
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    );
                  })()
                ) : (
                  <EmptyNote>No store sales recorded today.</EmptyNote>
                )}
              </div>
            </div>
          </section>

          {/* ── stock and wastage ──────────────────────────────────────── */}
          <section className="space-y-3">
            <SectionTitle title="Stock and wastage" />
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-5">
              <div className={`${PANEL} overflow-hidden lg:col-span-3`}>
                <div className="flex items-center justify-between gap-3 border-b border-zinc-200 px-4 py-3">
                  <p className={`text-sm font-semibold ${INK}`}>
                    Low stock
                    {data.lowStock && data.lowStock.count > 0 ? (
                      <span className={`ml-2 text-xs font-semibold tabular-nums ${RED}`}>{data.lowStock.count}</span>
                    ) : null}
                  </p>
                  {can('inventory.stock.read') ? <TextLink href="/inventory/stock">View all</TextLink> : null}
                </div>
                {data.lowStock && data.lowStock.count > 0 && data.lowStock.items && data.lowStock.items.length > 0 ? (
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className={`border-b border-zinc-200 text-left text-xs font-medium ${MUTED}`}>
                          <th className="px-4 py-2 font-medium">Item</th>
                          <th className="whitespace-nowrap px-4 py-2 text-right font-medium">On hand</th>
                          <th className="whitespace-nowrap px-4 py-2 text-right font-medium">Reorder at</th>
                          {canReceive ? <th className="px-4 py-2" aria-label="Actions" /> : null}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-zinc-100">
                        {data.lowStock.items.slice(0, 4).map((item) => (
                          <tr key={item.itemId}>
                            <td className="px-4 py-2.5">
                              <p className={`font-medium ${INK}`}>{item.itemName}</p>
                              {item.outletCode ? <p className={`text-xs ${MUTED}`}>{item.outletCode}</p> : null}
                            </td>
                            <td className={`whitespace-nowrap px-4 py-2.5 text-right font-semibold tabular-nums ${RED}`}>
                              {num(item.qtyOnHand).toFixed(2)} {item.unitCode}
                            </td>
                            <td className={`whitespace-nowrap px-4 py-2.5 text-right text-xs tabular-nums ${MUTED}`}>
                              {num(item.reorderLevel).toFixed(2)} {item.unitCode}
                            </td>
                            {canReceive ? (
                              <td className="px-4 py-2.5 text-right">
                                <Link
                                  href={`/inventory/receive?itemId=${encodeURIComponent(item.itemId)}`}
                                  className={`text-xs font-semibold ${INK} underline-offset-2 hover:text-[var(--color-primary)] hover:underline focus-visible:outline-none focus-visible:underline`}
                                >
                                  Receive
                                </Link>
                              </td>
                            ) : null}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <EmptyNote>Every item is above its reorder level.</EmptyNote>
                )}
              </div>

              <div className={`${PANEL} overflow-hidden lg:col-span-2`}>
                <div className="flex items-center justify-between gap-3 border-b border-zinc-200 px-4 py-3">
                  <p className={`text-sm font-semibold ${INK}`}>
                    Wastage
                    {data.wastage && num(data.wastage.value) > 0 ? (
                      <span className={`ml-2 text-xs font-medium ${MUTED}`}>{money(data.wastage.value)}</span>
                    ) : null}
                  </p>
                  {can('analytics.waste.read') ? <TextLink href="/reports/wastage">Report</TextLink> : null}
                </div>
                {data.wastage && num(data.wastage.value) > 0 && data.wastage.topItems && data.wastage.topItems.length > 0 ? (
                  <ul className="divide-y divide-zinc-100">
                    {data.wastage.topItems.slice(0, 4).map((item) => (
                      <li key={item.itemId} className="flex items-center justify-between gap-3 px-4 py-2.5">
                        <div className="min-w-0">
                          <p className={`truncate text-sm font-medium ${INK}`}>{item.itemName}</p>
                          <p className={`text-xs ${MUTED}`}>
                            {num(item.quantity).toFixed(2)} {item.unitCode}
                          </p>
                        </div>
                        <p className={`shrink-0 text-sm font-semibold tabular-nums ${INK}`}>{money(item.approxValue)}</p>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <EmptyNote>No wastage recorded for this period.</EmptyNote>
                )}
              </div>
            </div>
          </section>
        </>
      )}
    </div>
  );
}
